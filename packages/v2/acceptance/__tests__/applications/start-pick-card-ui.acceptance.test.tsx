import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { StrictMode, useSyncExternalStore } from "react";
import { expect, expectTypeOf, it, onTestFinished } from "vitest";
import { createStandaloneClient } from "../../../../../apps/yo-chat-v2/src/standalone/client.ts";
import {
  ToolView,
  defineToolUI,
  type InteractionGenerator,
  type ToolInteractionView,
  type ToolPart,
  type ToolUIError,
} from "@sweatpan.tsx/chat";
import { pickCard } from "../../../../../apps/yo-chat-v2/src/tools/pick-card.ts";
import { CardPicker } from "../../../../../apps/yo-chat-v2/src/cards/CardPicker.tsx";
import { cardUI } from "../../../../../apps/yo-chat-v2/src/cards/card-ui.tsx";
import { createStandaloneHandlers } from "../../../../../apps/yo-chat-v2/src/standalone/server.ts";
import {
  pickCardContract,
  type PlayingCard,
} from "../../../../../apps/yo-chat-v2/src/cards/contracts.ts";
import { drawCards, chooseCard } from "../../../../../apps/yo-chat-v2/src/tools/pick-card.ts";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { createToolHost } from "@sweatpan.ts/tools";
import type { Runtime } from "@sweatpan.ts/runtime";

// Deterministic external deck capability, installed at the same host composition site.
function createCardHandlers<Y>(runtime: Runtime<Y>, open: () => DatabaseSync) {
  const host = createToolHost(runtime, {
    name: "cards",
    storage: sqliteToolStorage(runtime, open),
    *configure({ effects }) {
      yield* effects.install(drawCards, function* (count) {
        return {
          ok: true,
          value: [
            { rank: "A", suit: "spades", display: "A♠" },
            { rank: "Q", suit: "hearts", display: "Q♥" },
            { rank: "7", suit: "clubs", display: "7♣" },
          ].slice(0, count),
        };
      });
    },
  });
  return createStandaloneHandlers(runtime, host, pickCard);
}
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime((runtime) => {
  for (const lost of ["none", "before-acceptance", "after-acceptance"] as const) {
    it(`${runtime.name}: card picker reloads and recovers ${lost} without changing its command`, async () => {
      window.sessionStorage.clear();
      const directory = mkdtempSync(join(tmpdir(), "card-ui-"));
      const path = join(directory, "cards.sqlite");
      const dbs: DatabaseSync[] = [];
      const handlers = createCardHandlers(runtime, () => {
        const db = new DatabaseSync(path);
        dbs.push(db);
        return db;
      });
      const starts: string[] = [];
      const answers: { execution: string; body: unknown }[] = [];
      const receipts: { receipt: string; duplicate: boolean }[] = [];
      let lose = lost !== "none";
      let view: ReturnType<typeof render> | undefined;
      onTestFinished(() => {
        view?.unmount();
        window.sessionStorage.clear();
        rmSync(directory, { recursive: true, force: true });
      });
      const send = async (url: string, init: RequestInit) => {
        const request = new Request(new URL(url, "http://localhost"), init);
        const execution = new URL(request.url).pathname.split("/").at(-1)!;
        const context = { request, params: { execution } };
        if (request.method === "GET") {
          return handlers.GET(context);
        }
        if (request.method === "POST") {
          starts.push(execution);
          return handlers.POST(context);
        }
        answers.push({ execution, body: await request.clone().json() });
        if (lose && lost === "before-acceptance") {
          lose = false;
          throw new Error("Connection lost");
        }
        const response = await handlers.PUT(context);
        receipts.push(await response.clone().json());
        if (lose) {
          lose = false;
          throw new Error("Receipt lost");
        }
        return response;
      };
      const mount = () =>
        render(
          <StrictMode>
            <CardPicker fetch={send} />
          </StrictMode>,
        );
      view = mount();
      fireEvent.click(await view.findByRole("button", { name: "Start picking" }));
      await view.findByRole("button", { name: "Q♥" });
      expect(starts).toHaveLength(1);
      // A full component remount reuses browser storage and reads the persisted question.
      view.unmount();
      view = mount();
      fireEvent.click(await view.findByRole("button", { name: "Q♥" }));
      if (lost !== "none") {
        await view.findByRole("alert");
        expect(view.getByRole("button", { name: "A♠" }).hasAttribute("disabled")).toBe(true);
        fireEvent.click(view.getByRole("button", { name: "Retry same answer" }));
      }
      await view.findByText("You picked Q♥.");
      expect(starts).toHaveLength(1);
      expect(answers).toHaveLength(lost === "none" ? 1 : 2);
      expect(answers.every((answer) => answer.execution === starts[0])).toBe(true);
      // tool-http/2 answers carry the exact root wait target alongside its grant.
      expect(answers[0]!.body).toMatchObject({
        target: { execution: starts[0], program: pickCard.id },
        outcome: { ok: true, value: { display: "Q♥" } },
      });
      if (lost !== "none") {
        expect(answers[1]).toEqual(answers[0]);
      }
      if (lost === "after-acceptance") {
        expect(receipts.map((receipt) => receipt.duplicate)).toEqual([false, true]);
        expect(receipts[0].receipt).toBe(receipts[1].receipt);
      }
      view.unmount();
      view = mount();
      await view.findByText("You picked Q♥.");
      expect(view.getByRole("button", { name: "Q♥" }).hasAttribute("disabled")).toBe(true);
      expect(view.getByText("You picked: Q♥")).toBeTruthy();
      expect(answers).toHaveLength(lost === "none" ? 1 : 2);
      fireEvent.click(view.getByRole("button", { name: "Pick another card" }));
      await view.findByRole("button", { name: "A♠" });
      expect(starts).toHaveLength(2);
      expect(starts[1]).not.toBe(starts[0]);
      for (const db of dbs) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
    });
  }

  it(`${runtime.name}: reload retains an uncertain answer and unmount ignores a late response`, async () => {
    window.sessionStorage.clear();
    const directory = mkdtempSync(join(tmpdir(), "card-ui-pending-"));
    const path = join(directory, "cards.sqlite");
    const handlers = createCardHandlers(runtime, () => new DatabaseSync(path));
    let lose = true;
    let loseStart = true;
    const starts: string[] = [];
    const sent: unknown[] = [];
    let release: (() => void) | undefined;
    let hold = false;
    let view: ReturnType<typeof render> | undefined;
    onTestFinished(() => {
      release?.();
      view?.unmount();
      window.sessionStorage.clear();
      rmSync(directory, { recursive: true, force: true });
    });
    const send = async (url: string, init: RequestInit) => {
      const request = new Request(new URL(url, "http://localhost"), init);
      const execution = new URL(request.url).pathname.split("/").at(-1)!;
      const context = { request, params: { execution } };
      if (request.method === "POST") {
        starts.push(execution);
        const response = await handlers.POST(context);
        if (loseStart) {
          loseStart = false;
          throw new Error("Start response lost");
        }
        return response;
      }
      if (request.method === "GET") {
        return handlers.GET(context);
      }
      sent.push(await request.clone().json());
      if (lose) {
        lose = false;
        throw new Error("Offline before delivery");
      }
      const response = await handlers.PUT(context);
      if (hold) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return response; // deliberately ignores abort to test late-response ownership
    };
    view = render(<CardPicker fetch={send} />);
    fireEvent.click(await view.findByRole("button", { name: "Start picking" }));
    await view.findByRole("alert");
    fireEvent.click(view.getByRole("button", { name: "Retry start" }));
    fireEvent.click(await view.findByRole("button", { name: "7♣" }));
    expect(starts).toHaveLength(2);
    expect(starts[1]).toBe(starts[0]);
    await view.findByRole("alert");
    view.unmount();
    view = render(<CardPicker fetch={send} />);
    await waitFor(() =>
      expect(
        view!.getByRole("button", { name: "Retry same answer" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(view.getByRole("button", { name: "A♠" }).hasAttribute("disabled")).toBe(true);
    hold = true;
    fireEvent.click(view.getByRole("button", { name: "Retry same answer" }));
    await waitFor(() => expect(release).toBeDefined());
    view.unmount();
    view = render(<CardPicker fetch={send} />);
    await view.findByText("You picked 7♣.");
    fireEvent.click(view.getByRole("button", { name: "Pick another card" }));
    await view.findByRole("button", { name: "A♠" });
    const retained = window.sessionStorage.getItem("yo-chat:pick-card:v3");
    await act(async () => {
      release!();
    });
    expect(window.sessionStorage.getItem("yo-chat:pick-card:v3")).toBe(retained);
    expect(sent[1]).toEqual(sent[0]);
    expect(view.queryByText("You picked 7♣.")).toBeNull();
  });
});

/** A running card tool holding exactly the given interactions, as a chat or standalone source folds it. */
function cardPart(interactions: readonly ToolInteractionView[]): ToolPart {
  return {
    type: "tool",
    id: "call-card",
    name: pickCardContract.name!,
    program: pickCard.id,
    invocation: { kind: "model", callId: "call-card" },
    state: "running",
    phase: "awaiting-input",
    parts: interactions.map((interaction) => ({ type: "interaction", interaction })),
  };
}

forEachRuntime((runtime) => {
  it(`${runtime.name}: one tool UI renders an interaction in any location without owning delivery`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "card-outlet-"));
    const handlers = createCardHandlers(
      runtime,
      () => new DatabaseSync(join(directory, "cards.sqlite")),
    );
    let writes = 0;
    const client = createStandaloneClient(pickCard, {
      endpoint: "/cards",
      fetch: async (url, init) => {
        const request = new Request(new URL(url, "http://localhost"), init);
        const context = {
          request,
          params: { execution: new URL(request.url).pathname.split("/").at(-1)! },
        };
        if (request.method === "POST") {
          return handlers.POST(context);
        }
        if (request.method === "PUT") {
          writes++;
          return handlers.PUT(context);
        }
        return handlers.GET(context);
      },
    });
    let ui: ReturnType<typeof render> | undefined;
    onTestFinished(() => {
      ui?.unmount();
      client.disconnect();
      rmSync(directory, { recursive: true, force: true });
    });
    await client.connect();
    await client.start({});
    expect(cardUI.program).toBe(pickCard.id);
    const checkChoose: InteractionGenerator<typeof chooseCard> = function* (input) {
      expectTypeOf(input.cards).toEqualTypeOf<PlayingCard[]>();
      return input.cards[0]!;
    };
    void defineToolUI(pickCardContract, { interactions: { chooseCard: checkChoose } });
    const tools = [cardUI];
    const question = client.interactions.getSnapshot()[0]!;
    // The application chooses where a part renders; the session owns delivery.
    function Placed({ placement, at }: { readonly placement: string; readonly at: string }) {
      const { part } = useSyncExternalStore(client.subscribe, client.getSnapshot);
      return placement === at && part ? <ToolView part={part} tools={tools} /> : null;
    }
    const layout = (placement: string) => (
      <StrictMode>
        <section aria-label="Message tree">
          <article>
            <Placed placement={placement} at="inline" />
          </article>
        </section>
        <aside aria-label="Sidebar">
          <Placed placement={placement} at="sidebar" />
        </aside>
      </StrictMode>
    );
    ui = render(layout("inline"));
    expect(
      within(ui.getByRole("region", { name: "Message tree" })).getByRole("button", {
        name: "Q♥",
      }),
    ).toBeTruthy();
    expect(within(ui.getByRole("complementary")).queryByRole("button")).toBeNull();
    ui.rerender(layout("sidebar"));
    expect(
      within(ui.getByRole("region", { name: "Message tree" })).queryByRole("button"),
    ).toBeNull();
    expect(writes).toBe(0);
    ui.unmount();
    expect(client.interactions.getSnapshot()[0]!.canRespond).toBe(true);
    ui = render(layout("sidebar"));
    fireEvent.click(within(ui.getByRole("complementary")).getByRole("button", { name: "Q♥" }));
    await ui.findByText("You picked: Q♥");
    await waitFor(() => expect(client.interactions.getSnapshot()[0]!.state).toBe("replied"));
    expect(client.interactions.getSnapshot()[0]!.id).toBe(question.id);
    ui.rerender(layout("inline"));
    expect(
      within(ui.getByRole("region", { name: "Message tree" }))
        .getByRole("button", { name: "Q♥" })
        .hasAttribute("disabled"),
    ).toBe(true);
    await act(async () => {
      await question.respond({ rank: "A", suit: "spades", display: "A♠" });
    });
    expect(writes).toBe(1);
    expect(client.getSnapshot().error).toBeUndefined();
    const completed = client.getSnapshot().view;
    expect(completed?.status).toBe("completed");
    if (completed?.status === "completed") {
      expectTypeOf(completed.value.card).toEqualTypeOf<PlayingCard>();
      expect(completed.value.card).toEqual({ rank: "Q", suit: "hearts", display: "Q♥" });
      const answered = client.interactions.getSnapshot()[0]!;
      ui.rerender(
        <ToolView
          part={cardPart([
            answered,
            { ...answered, id: "unknown-effect", effect: "future/effect" },
            { ...answered, id: "unknown-program", program: "future/program" },
          ])}
          tools={tools}
        />,
      );
      expect(ui.getByText("You picked: Q♥")).toBeTruthy();
      expect(ui.getByText("No UI registered for future/program").getAttribute("role")).toBe(
        "status",
      );
      expect(ui.getByText(`No UI registered for ${pickCard.id}/future/effect`)).toBeTruthy();
    }
  });

  it(`${runtime.name}: a generator runs a multi-step ctx.render wizard and runs ctx.ensure cleanup once settled`, async () => {
    const cleanups: string[] = [];
    const answers: unknown[] = [];
    function StepOne({ onRespond }: { readonly onRespond: (draft: string) => void }) {
      return <button onClick={() => onRespond("A♠")}>Pick draft</button>;
    }
    function StepTwo({
      draft,
      onRespond,
    }: {
      readonly draft: string;
      readonly onRespond: (confirmed: boolean) => void;
    }) {
      return (
        <div>
          <span>Confirm {draft}?</span>
          <button onClick={() => onRespond(false)}>Back</button>
          <button onClick={() => onRespond(true)}>Confirm</button>
        </div>
      );
    }
    const wizard = defineToolUI(pickCardContract, {
      interactions: {
        *chooseCard(input, ctx) {
          yield* ctx.ensure(() => {
            cleanups.push("wizard-closed");
          });
          while (true) {
            const draft = yield* ctx.render(StepOne, {});
            const ok = yield* ctx.render(StepTwo, { draft });
            if (ok) {
              return input.cards[0]!;
            }
          }
        },
      },
    });
    const interaction: ToolInteractionView = {
      id: "q-wizard",
      execution: "exec-1",
      program: pickCard.id,
      effect: chooseCard.id,
      input: {
        prompt: "Pick a card",
        cards: [{ rank: "A", suit: "spades", display: "A♠" }],
      },
      state: "waiting",
      delivery: "idle",
      canRespond: true,
      async respond(value: unknown) {
        answers.push(value);
      },
    };
    const ui = render(
      <StrictMode>
        <ToolView part={cardPart([interaction])} tools={[wizard]} />
      </StrictMode>,
    );
    onTestFinished(() => ui.unmount());
    // Step 1 -> Step 2 -> Back -> Step 1 -> Step 2 -> Confirm -> single reply
    fireEvent.click(await ui.findByRole("button", { name: "Pick draft" }));
    expect(await ui.findByText("Confirm A♠?")).toBeTruthy();
    expect(answers).toHaveLength(0);
    fireEvent.click(ui.getByRole("button", { name: "Back" }));
    fireEvent.click(await ui.findByRole("button", { name: "Pick draft" }));
    fireEvent.click(await ui.findByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]).toEqual({ rank: "A", suit: "spades", display: "A♠" });
    expect(cleanups).toContain("wizard-closed");
  });

  it(`${runtime.name}: generator errors reach onError and the alert fallback`, async () => {
    const reported: ToolUIError[] = [];
    const broken = defineToolUI(pickCardContract, {
      interactions: {
        *chooseCard(_input, _ctx) {
          throw new Error("Wizard exploded");
        },
      },
    });
    const interaction: ToolInteractionView = {
      id: "q-broken",
      execution: "exec-broken",
      program: pickCard.id,
      effect: chooseCard.id,
      input: {
        prompt: "Pick a card",
        cards: [{ rank: "A", suit: "spades", display: "A♠" }],
      },
      state: "waiting",
      delivery: "idle",
      canRespond: true,
      async respond() {},
    };
    const ui = render(
      <StrictMode>
        <ToolView
          part={cardPart([interaction])}
          tools={[broken]}
          onError={(failure) => reported.push(failure)}
        />
      </StrictMode>,
    );
    onTestFinished(() => ui.unmount());
    const alert = await ui.findByRole("alert");
    expect(alert.textContent).toContain("Wizard exploded");
    expect(reported.length).toBeGreaterThanOrEqual(1);
    expect(reported[0]).toMatchObject({
      program: pickCard.id,
      effect: chooseCard.id,
      interaction: "q-broken",
    });
  });
});
