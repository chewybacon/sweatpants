import { EventType } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { createReadableStream } from "@sweatpan.ts/runtime";
import type { AgUiRunEvent } from "@sweatpan.ts/protocols-ag-ui";
import type { ChatView } from "@sweatpan.ts/protocols";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { cardChatConfig } from "../../../../../apps/yo-chat-v2/src/server/card-chat-program.ts";
import { setupCardChat } from "../../../../../apps/yo-chat-v2/src/server/card-chat-setup.ts";
type CardRunEvent = AgUiRunEvent<ChatView>;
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
      cardChatConfig,
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () =>
        ({
          stream(request) {
            return {
              *[Symbol.iterator]() {
                requests.push(structuredClone(request));
                const userCount = request.history.filter((entry) => entry.role === "user").length;
                const result = [...request.history]
                  .reverse()
                  .find((entry) => entry.role === "tool");
                const text =
                  userCount > 1
                    ? `I remember: ${result?.content}`
                    : `You chose: ${result?.content}`;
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
                const chunks = result ? [text.slice(0, 12), text.slice(12)] : [];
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
        }) satisfies ChatSampling<never>,
      setupCardChat,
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
    const events = (await read.text())
      .split("\n\n")
      .filter((event) => event.startsWith("data: "))
      .map((event) => JSON.parse(event.slice(6)));
    const observed = events.find((event) => event.type === EventType.CUSTOM).value;
    const question = observed.turns[0].parts.find((part: { type: string }) => part.type === "tool")
      .questions[0];
    expect(events.at(-1)).toMatchObject({
      type: "RUN_FINISHED",
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: question.id,
            reason: "input_required",
            metadata: { "sweatpants/question": question },
          },
        ],
      },
    });
    expect(EventSchemas.safeParse(events.at(-1)).success).toBe(true);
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
    expect(await rejected.text()).toContain("RUN_ERROR");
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
      cardChatConfig,
      open,
      async () => ({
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
                  return {
                    done: true as const,
                    value: {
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
                    },
                  };
                },
              };
            },
          };
        },
      }),
      setupCardChat,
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
    const prefix: CardRunEvent[] = [];
    for (let index = 0; index < 3; index++) {
      const a = await first.read();
      const b = await second.read();
      expect(a).toEqual(b);
      expect(a.done).toBe(false);
      prefix.push(a.value!);
    }
    expect(prefix.map((event) => event.type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
    ]);
    await first.cancel();
    // This offset belongs to this retained attempt only, not to the journal.
    const resumed = createReadableStream(runtime, run.events(prefix.length)).getReader();
    onTestFinished(() => resumed.cancel());
    const pending = resumed.read();
    release();
    expect((await pending).value).toEqual({
      type: "TEXT_MESSAGE_CONTENT",
      messageId: (prefix[2] as { messageId: string }).messageId,
      delta: " world",
    });
    const suffix: CardRunEvent[] = [];
    while (true) {
      const item = await resumed.read();
      if (item.done) {
        break;
      }
      suffix.push(item.value);
    }
    expect(suffix.map((event) => event.type)).toEqual([
      "TEXT_MESSAGE_END",
      "CUSTOM",
      "RUN_FINISHED",
    ]);
    expect(suffix.find((event) => event.type === EventType.RUN_FINISHED)?.outcome).toBeUndefined();
    const view = await owner.result;
    expect(view.turns[0]?.status).toBe("completed");
    expect(calls).toBe(1);
    // A slow reader sees all retained events even after production has completed.
    const slow: CardRunEvent[] = [];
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
      cardChatConfig,
      open,
      async () => {
        throw new Error("Read cannot resolve provider");
      },
      setupCardChat,
    ).createRun("stream-test", null);
    const replay = createReadableStream(runtime, reopened.events()).getReader();
    const readOwner = runtime.start(() => reopened.run());
    const restored: CardRunEvent[] = [];
    while (true) {
      const item = await replay.read();
      if (item.done) {
        break;
      }
      restored.push(item.value);
    }
    await readOwner.result;
    expect(restored.map((event) => event.type)).toEqual(["RUN_STARTED", "CUSTOM", "RUN_FINISHED"]);
    expect(restored.find((event) => event.type === EventType.CUSTOM)).toMatchObject({
      value: view,
    });
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
  });

  it(`${runtime.name}: an aborted request closes the stream even before production begins`, async () => {
    const { handlers } = createAcceptanceChatApp(
      runtime,
      cardChatConfig,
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
    expect(await response.text()).toBe("");
  });
});

forEachRuntime((runtime) => {
  it(`${runtime.name}: the HTTP owner joins interruption without logically cancelling the turn`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "card-request-owner-"));
    const connections: DatabaseSync[] = [];
    let aborted = false;
    const { handlers } = createAcceptanceChatApp(
      runtime,
      cardChatConfig,
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => ({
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
                  return yield* runtime.fromPromise<never>(
                    (signal) =>
                      new Promise((_, reject) => {
                        signal.addEventListener(
                          "abort",
                          () => {
                            aborted = true;
                            reject(signal.reason);
                          },
                          { once: true },
                        );
                        if (signal.aborted) {
                          aborted = true;
                          reject(signal.reason);
                        }
                      }),
                  );
                },
              };
            },
          };
        },
      }),
    );
    const response = await handlers.POST({
      request: new Request("http://localhost/api/card-chat/interruption", {
        method: "POST",
        body: JSON.stringify({
          type: "message",
          command: crypto.randomUUID(),
          prompt: "Hello",
          after: null,
        }),
      }),
      params: { thread: "interruption" },
    });
    // Neither an unconsumed response nor its construction owns active work yet.
    expect(connections).toHaveLength(0);
    const reader = response.body!.getReader();
    onTestFinished(async () => {
      await reader.cancel();
      rmSync(directory, { recursive: true, force: true });
    });
    const decoder = new TextDecoder();
    while (true) {
      const item = await reader.read();
      expect(item.done).toBe(false);
      if (decoder.decode(item.value).includes("TEXT_MESSAGE_CONTENT")) {
        break;
      }
    }
    await reader.cancel();
    expect(connections.length).toBeGreaterThan(0);
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
    expect(aborted).toBe(true);
    const reopened = await handlers.GET({
      request: new Request("http://localhost/api/card-chat/interruption"),
      params: { thread: "interruption" },
    });
    const events = (await reopened.text())
      .split("\n\n")
      .filter(Boolean)
      .map((event) => JSON.parse(event.slice(6)));
    const view = events.find((event) => event.type === EventType.CUSTOM).value;
    expect(view.turns).toHaveLength(1);
    expect(view.turns[0].status).toBe("running");
  });
});
