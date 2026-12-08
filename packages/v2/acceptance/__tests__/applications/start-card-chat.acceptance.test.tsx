import { createReadableStream } from "@sweatpan.ts/runtime";
import { type ChatRunEvent } from "@sweatpan.ts/chat";
import { chatView, iterateChatPartQuestions } from "@sweatpan.ts/chat/wire";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams/client";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { cardChatConfig } from "../../../../../apps/yo-chat-v2/src/server/card-chat-program.ts";
import { installCardDeck } from "../../../../../apps/yo-chat-v2/src/server/card-capabilities.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { expect, it, onTestFinished } from "vitest";
import type { ChatLoopRequest, ChatSampling } from "@sweatpan.ts/chat";
import type { ModelResponse } from "@sweatpan.ts/providers";
import { CardChat } from "../../../../../apps/yo-chat-v2/src/card-chat/CardChat.tsx";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime((runtime) => {
  it(`${runtime.name}: model card chat resumes its picker, confirms a lost answer and remembers the selection`, async () => {
    sessionStorage.clear();
    const directory = mkdtempSync(join(tmpdir(), "card-chat-"));
    const requests: ChatLoopRequest[] = [];
    const connections: DatabaseSync[] = [];
    const { handlers } = createAcceptanceChatApp(
      runtime,
      { ...cardChatConfig, effects: installCardDeck },
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => {
        const respond = (request: ChatLoopRequest) => {
          requests.push(structuredClone(request));
          const userCount = request.history.filter((entry) => entry.role === "user").length;
          const result = [...request.history].reverse().find((entry) => entry.role === "tool");
          const text =
            userCount > 1 ? `I remember: ${result?.content}` : `You chose: ${result?.content}`;
          const content: ModelResponse["message"]["content"] = !result
            ? [
                {
                  type: "tool-call",
                  toolCall: {
                    id: "card-call",
                    name: "pick_card",
                    input: { count: 3 },
                    thoughtSignature: null,
                  },
                },
              ]
            : [{ type: "text", text }];
          const value = {
            ok: true as const,
            value: {
              model: { id: "scripted", api: "scripted", provider: "scripted" },
              response: {
                message: { role: "assistant" as const, content },
                source: null,
                usage: null,
                stopReason: null,
                responseId: null,
                errorMessage: null,
              },
            },
          };
          return { chunks: result ? [text.slice(0, 12), text.slice(12)] : [], value };
        };
        return {
          stream(request) {
            return {
              *[Symbol.iterator]() {
                const { chunks, value } = respond(request);
                let index = 0;
                return {
                  *next() {
                    if (index < chunks.length) {
                      return { done: false as const, value: chunks[index++]! };
                    }
                    return { done: true as const, value };
                  },
                };
              },
            };
          },
        } satisfies ChatSampling<never>;
      },
    );
    let lose = true;
    const bodies: string[] = [];
    const send: typeof fetch = async (url, init) => {
      const request = new Request(new URL(String(url), "http://localhost"), init);
      const context = {
        request,
        params: { thread: new URL(request.url).pathname.split("/").at(-1)! },
      };
      if (request.method === "GET") {
        return handlers.GET(context);
      }
      const body = await request.clone().text();
      bodies.push(body);
      const response = await handlers.POST(context);
      if (lose && JSON.parse(body).type === "answer") {
        lose = false;
        await response.text();
        throw new Error("Lost answer confirmation");
      }
      return response;
    };
    let ui: ReturnType<typeof render> | undefined;
    onTestFinished(() => {
      ui?.unmount();
      sessionStorage.clear();
      rmSync(directory, { recursive: true, force: true });
    });
    const mount = () =>
      render(
        <StrictMode>
          <CardChat fetch={send} />
        </StrictMode>,
      );
    ui = mount();
    await waitFor(() =>
      expect(ui!.getByRole("button", { name: "Pick a card" }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(ui.getByRole("button", { name: "Pick a card" }));
    await ui.findByText("Pick one of these 3 cards:");
    const cards = ui
      .getAllByRole("button")
      .map((button) => button.textContent!)
      .filter((label) => /[♠♥♦♣]/.test(label));
    expect(cards).toHaveLength(3);
    expect(new Set(cards).size).toBe(3);
    expect(requests).toHaveLength(1);
    const retained = JSON.parse(sessionStorage.getItem("sweatpants:chat:%2Fapi%2Fcard-chat")!);
    const read = await handlers.GET({
      request: new Request(`http://localhost/api/card-chat/${retained.current}`),
      params: { thread: retained.current },
    });
    const events: ChatRunEvent[] = [];
    await readDurableStreamResponse(read, (item) => {
      events.push(item as ChatRunEvent);
    });
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("finished");
    if (!terminal || terminal.type !== "finished") {
      throw new Error("Expected finished event");
    }
    const observed = chatView.parse(terminal.view);
    const question = [...iterateChatPartQuestions(observed.turns[0]!.messages[0]!.parts)][0]!;
    if (question.state !== "open") {
      throw new Error("Expected open question");
    }
    const rejected = await handlers.POST({
      request: new Request(`http://localhost/api/card-chat/${retained.current}`, {
        method: "POST",
        body: JSON.stringify({
          type: "answer",
          root: question.root,
          execution: question.execution,
          grant: question.grant,
          value: { rank: "Joker", suit: "none", display: "Joker" },
        }),
      }),
      params: { thread: retained.current },
    });
    const rejectedEvents: ChatRunEvent[] = [];
    await readDurableStreamResponse(rejected, (item) => {
      rejectedEvents.push(item as ChatRunEvent);
    });
    expect(rejectedEvents.at(-1)?.type).toBe("error");
    expect(requests).toHaveLength(1);
    ui.unmount();
    ui = mount();
    await ui.findByRole("button", { name: cards[0] });
    expect(requests).toHaveLength(1);
    fireEvent.click(ui.getByRole("button", { name: cards[0] }));
    await ui.findByRole("alert");
    expect(ui.getByRole("button", { name: cards[1] }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(ui.getByRole("button", { name: "Retry same command" }));
    await ui.findByText(/^You chose:/);
    expect(bodies[2]).toBe(bodies[1]);
    expect(requests).toHaveLength(2);
    ui.unmount();
    ui = mount();
    await ui.findByText(`You picked: ${cards[0]}`);
    expect(ui.getByRole("button", { name: cards[0] }).hasAttribute("disabled")).toBe(true);
    const composer = ui.getByRole("textbox");
    fireEvent.input(composer, { target: { textContent: "Which card did I pick?" } });
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
    await ui.findByText(/^I remember:/);
    expect(ui.getByText(/^I remember:/).textContent).toContain(cards[0]);
    expect(requests).toHaveLength(3);
    fireEvent.click(ui.getByRole("button", { name: "New conversation" }));
    await ui.findByText("What will you draw?");
    expect(ui.queryByText(`You picked: ${cards[0]}`)).toBeNull();
    await waitFor(() =>
      expect(ui!.getByRole("button", { name: "Pick a card for me" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    fireEvent.click(ui.getByRole("button", { name: "Pick a card for me" }));
    await ui.findByText(`You picked: ${cards[0]}`);
    expect(requests).toHaveLength(3);
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
  });
});

forEachRuntime((runtime) => {
  it(`${runtime.name}: run readers pull independently, reconnect by offset, and never own production`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "card-run-"));
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const connections: DatabaseSync[] = [];
    const open = () => {
      const db = new DatabaseSync(join(directory, "chat.sqlite"));
      connections.push(db);
      return db;
    };
    const app = createAcceptanceChatApp(
      runtime,
      { ...cardChatConfig, effects: installCardDeck },
      open,
      async () => {
        const result = {
          ok: true as const,
          value: {
            model: { id: "scripted", api: "scripted", provider: "scripted" },
            response: {
              message: {
                role: "assistant" as const,
                content: [{ type: "text" as const, text: "Hello world" }],
              },
              source: null,
              usage: null,
              stopReason: null,
              responseId: null,
              errorMessage: null,
            },
          },
        };
        return {
          stream() {
            return {
              *[Symbol.iterator]() {
                calls++;
                let step = 0;
                return {
                  *next() {
                    if (step === 0) {
                      step = 1;
                      return { done: false as const, value: "Hello" };
                    }
                    if (step === 1) {
                      step = 2;
                      yield* runtime.fromPromise(() => ready);
                      return { done: false as const, value: " world" };
                    }
                    return { done: true as const, value: result };
                  },
                };
              },
            };
          },
        };
      },
    );
    const run = app.createRun("stream-test", {
      type: "message",
      command: crypto.randomUUID(),
      prompt: "Hello",
      after: null,
    });
    const first = createReadableStream(runtime, run.events()).getReader();
    const second = createReadableStream(runtime, run.events()).getReader();
    expect(calls).toBe(0);
    const owner = runtime.start(() => run.run());
    onTestFinished(async () => {
      release();
      await first.cancel();
      await second.cancel();
      await owner.cancel();
      rmSync(directory, { recursive: true, force: true });
    });
    const prefix: ChatRunEvent[] = [];
    for (let index = 0; index < 2; index++) {
      const a = await first.read();
      const b = await second.read();
      expect(a).toEqual(b);
      expect(a.done).toBe(false);
      prefix.push(a.value!);
    }
    expect(prefix.map((event) => event.type)).toEqual(["started", "text-delta"]);
    await first.cancel();
    // This offset belongs to this retained attempt only, not to the journal.
    const resumed = createReadableStream(runtime, run.events(prefix.length)).getReader();
    onTestFinished(() => resumed.cancel());
    const pending = resumed.read();
    release();
    expect((await pending).value).toEqual({
      type: "text-delta",
      messageId: (prefix[1] as { messageId: string }).messageId,
      delta: " world",
    });
    const suffix: ChatRunEvent[] = [];
    while (true) {
      const item = await resumed.read();
      if (item.done) {
        break;
      }
      suffix.push(item.value);
    }
    expect(suffix.map((event) => event.type)).toEqual(["finished"]);
    const view = await owner.result;
    expect(view.turns[0]?.status).toBe("completed");
    expect(calls).toBe(1);
    // A slow reader sees all retained events even after production has completed.
    const slow: ChatRunEvent[] = [];
    while (true) {
      const item = await second.read();
      if (item.done) {
        break;
      }
      slow.push(item.value);
    }
    expect(slow.slice(1)).toEqual(suffix);
    // A fresh request reconstructs accepted history without replaying transient deltas.
    const reopened = createAcceptanceChatApp(
      runtime,
      { ...cardChatConfig, effects: installCardDeck },
      open,
      async () => {
        throw new Error("Read cannot resolve provider");
      },
    ).createRun("stream-test", null);
    const replay = createReadableStream(runtime, reopened.events()).getReader();
    const readOwner = runtime.start(() => reopened.run());
    const restored: ChatRunEvent[] = [];
    while (true) {
      const item = await replay.read();
      if (item.done) {
        break;
      }
      restored.push(item.value);
    }
    await readOwner.result;
    expect(restored.map((event) => event.type)).toEqual(["started", "finished"]);
    expect(restored.find((event) => event.type === "finished")).toMatchObject({
      view,
    });
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
  });

  it(`${runtime.name}: an aborted request closes the stream even before production begins`, async () => {
    const { handlers } = createAcceptanceChatApp(
      runtime,
      { ...cardChatConfig, effects: installCardDeck },
      () => {
        throw new Error("Must not open");
      },
      async () => {
        throw new Error("Must not sample");
      },
    );
    const signal = AbortSignal.abort(new Error("Disconnected"));
    const response = await handlers.GET({
      request: new Request("http://localhost/api/card-chat/aborted", { signal }),
      params: { thread: "aborted" },
    });
    const abortedEvents: ChatRunEvent[] = [];
    const meta = await readDurableStreamResponse(response, (item) => {
      abortedEvents.push(item as ChatRunEvent);
    });
    expect(abortedEvents).toEqual([]);
    expect(meta.closed).toBe(true);
  });
});

forEachRuntime((runtime) => {
  const thread = "interruption";
  const message = {
    type: "message" as const,
    command: crypto.randomUUID(),
    prompt: "Hello",
    after: null,
  };
  /** A card chat whose model streams once, then blocks until physically stopped. */
  function blockingApp() {
    const directory = mkdtempSync(join(tmpdir(), "card-owner-"));
    const connections: DatabaseSync[] = [];
    const model = { aborted: false };
    const app = createAcceptanceChatApp(
      runtime,
      { ...cardChatConfig, effects: installCardDeck },
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => {
        const waitForAbort = () =>
          runtime.fromPromise<never>(
            (signal) =>
              new Promise((_, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    model.aborted = true;
                    reject(signal.reason);
                  },
                  { once: true },
                );
                if (signal.aborted) {
                  model.aborted = true;
                  reject(signal.reason);
                }
              }),
          );
        return {
          stream() {
            return {
              *[Symbol.iterator]() {
                let sent = false;
                return {
                  *next() {
                    if (!sent) {
                      sent = true;
                      return { done: false as const, value: "Working" };
                    }
                    return yield* waitForAbort();
                  },
                };
              },
            };
          },
        };
      },
    );
    onTestFinished(async () => {
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    });
    /** Read through a fresh app that cannot sample: shutdown recorded no cancellation. */
    async function reopenedStatus() {
      const { handlers } = createAcceptanceChatApp(
        runtime,
        { ...cardChatConfig, effects: installCardDeck },
        () => new DatabaseSync(join(directory, "chat.sqlite")),
        async () => {
          throw new Error("Must not sample");
        },
      );
      const events: ChatRunEvent[] = [];
      await readDurableStreamResponse(
        await handlers.GET({
          request: new Request(`http://localhost/api/card-chat/${thread}`),
          params: { thread },
        }),
        (item) => {
          events.push(item as ChatRunEvent);
        },
      );
      const finished = events.find((event) => event.type === "finished");
      if (!finished) {
        throw new Error("Expected finished event");
      }
      expect(finished.view.turns).toHaveLength(1);
      return finished.view.turns[0].status;
    }
    return { app, connections, model, reopenedStatus };
  }

  it(`${runtime.name}: the server owns a turn past its reader and shutdown joins it without logically cancelling it`, async () => {
    const { app, connections, model, reopenedStatus } = blockingApp();
    const response = await app.handlers.POST({
      request: new Request(`http://localhost/api/card-chat/${thread}`, {
        method: "POST",
        body: JSON.stringify(message),
      }),
      params: { thread },
    });
    const reader = response.body!.getReader();
    onTestFinished(() => reader.cancel());
    const decoder = new TextDecoder();
    while (true) {
      const item = await reader.read();
      expect(item.done).toBe(false);
      if (decoder.decode(item.value).includes("text-delta")) {
        break;
      }
    }
    // Dropping the only reader is a delivery event: the turn keeps its store and model
    // through a complete read round trip.
    await reader.cancel();
    const turnStore = connections[0];
    const live = await app.handlers.GET({
      request: new Request(`http://localhost/api/card-chat/${thread}`),
      params: { thread },
    });
    await readDurableStreamResponse(live, () => {});
    expect(model.aborted).toBe(false);
    expect(() => turnStore.prepare("SELECT 1")).not.toThrow();
    // Physical shutdown stops the model and joins cleanup before close resolves.
    await app.close();
    expect(model.aborted).toBe(true);
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
    expect(await reopenedStatus()).toBe("running");
  });

  it(`${runtime.name}: a caller-owned (CLI) turn stops with its scope without logically cancelling it`, async () => {
    const { app, connections, model, reopenedStatus } = blockingApp();
    const run = app.createRun(thread, message);
    const owner = runtime.start(() => run.run());
    onTestFinished(() => owner.cancel());
    await runtime.start(function* () {
      const events = yield* run.events();
      while (true) {
        const event = yield* events.next();
        if (event.done) {
          throw new Error("Expected streamed text");
        }
        if (event.value.type === "text-delta") {
          return;
        }
      }
    }).result;
    expect(model.aborted).toBe(false);
    // Exiting the owning scope stops advancement and joins cleanup.
    await owner.cancel();
    expect(model.aborted).toBe(true);
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
    await expect(owner.result).rejects.toThrow();
    expect(await reopenedStatus()).toBe("running");
  });
});
