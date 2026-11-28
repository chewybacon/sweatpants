import { EventType } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { cardChatConfig } from "../../../../../apps/yo-chat-v2/src/server/card-chat-program.ts";
import { setupCardChat } from "../../../../../apps/yo-chat-v2/src/server/card-chat-setup.ts";
import { createChatHttpHandlers } from "@sweatpan.ts/agent";
import { toAgUiEvents } from "@sweatpan.ts/ag-ui";
import {
  chatView,
  iterateChatPartQuestions,
  singleSampleStream,
  type ChatCommand,
} from "@sweatpan.ts/chat";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime((runtime) => {
  it(`${runtime.name}: AG-UI interrupts reconstruct all pending questions and disappear after durable answers`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "ag-ui-interactions-"));
    const connections: DatabaseSync[] = [];
    onTestFinished(() => {
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      rmSync(directory, { recursive: true, force: true });
    });
    let samples = 0;
    const app = createAcceptanceChatApp(
      runtime,
      cardChatConfig,
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => ({
        stream: (request) =>
          singleSampleStream(function* () {
            samples++;
            return {
              ok: true as const,
              value: {
                model: { id: "scripted", api: "scripted", provider: "scripted" },
                response: {
                  message: {
                    role: "assistant" as const,
                    content: request.history.some((entry) => entry.role === "tool")
                      ? [{ type: "text" as const, text: "Both selections accepted" }]
                      : [
                          { type: "text" as const, text: "Pick one from each hand." },
                          ...["first", "second"].map((id) => ({
                            type: "tool-call" as const,
                            toolCall: {
                              id,
                              name: "pick_card",
                              input: { count: 1 },
                              thoughtSignature: null,
                            },
                          })),
                        ],
                  },
                  source: null,
                  usage: null,
                  stopReason: null,
                  responseId: null,
                  errorMessage: null,
                },
              },
            };
          }),
      }),
      setupCardChat,
    );
    const handlers = createChatHttpHandlers(runtime, app, toAgUiEvents);
    async function read(command?: ChatCommand) {
      const context = {
        request: new Request(
          "http://localhost/api/card-chat/interrupts",
          command
            ? {
                method: "POST",
                body: JSON.stringify(command),
              }
            : undefined,
        ),
        params: { thread: "interrupts" },
      };
      const response = await (command ? handlers.POST(context) : handlers.GET(context));
      const events: ReturnType<typeof EventSchemas.parse>[] = [];
      await readDurableStreamResponse(response, (item) => {
        events.push(EventSchemas.parse(item));
      });
      return {
        terminal: events.at(-1),
        view: chatView.parse(events.find((event) => event.type === EventType.CUSTOM)?.value),
      };
    }
    const initial = await read({
      type: "message",
      command: crypto.randomUUID(),
      prompt: "Pick two cards",
      after: null,
    });
    const questions = initial.view.turns.flatMap((turn) => [
      ...iterateChatPartQuestions(turn.messages[0].parts),
    ]);
    const [message] = initial.view.turns[0].messages;
    expect(initial.view.turns[0].messages).toHaveLength(1);
    expect(message.parts).toMatchObject([
      { type: "text", text: "Pick one from each hand." },
      {
        type: "tool",
        invocation: { kind: "model", callId: "first" },
        state: "running",
        parts: [{ type: "interaction", question: { state: "open" } }],
      },
      {
        type: "tool",
        invocation: { kind: "model", callId: "second" },
        state: "running",
        parts: [{ type: "interaction", question: { state: "open" } }],
      },
    ]);
    expect(questions).toHaveLength(2);
    const expected = questions.map((question) => ({
      id: question.id,
      reason: "input_required",
      metadata: { "sweatpants/question": question },
    }));
    expect(initial.terminal).toMatchObject({
      outcome: { type: "interrupt", interrupts: expected },
    });
    const reopened = await read();
    expect(reopened.terminal).toMatchObject({
      outcome: { type: "interrupt", interrupts: expected },
    });
    expect(samples).toBe(1);
    for (const [index, question] of [...questions].reverse().entries()) {
      if (question.state !== "open") {
        throw new Error("Expected open question");
      }
      const input = question.input as { cards: unknown[] };
      const answered = await read({
        type: "answer",
        root: question.root,
        execution: question.execution,
        grant: question.grant,
        value: input.cards[0],
      });
      if (index === 0) {
        expect(answered.terminal).toMatchObject({
          outcome: { type: "interrupt", interrupts: [expected[0]] },
        });
        const restored = await read();
        expect(restored.view).toEqual(answered.view);
        expect(restored.view.turns[0].messages).toMatchObject([
          {
            id: message.id,
            parts: [
              { type: "text", text: "Pick one from each hand." },
              {
                type: "tool",
                invocation: { kind: "model", callId: "first" },
                parts: [{ type: "interaction", question: { id: questions[0].id, state: "open" } }],
              },
              {
                type: "tool",
                invocation: { kind: "model", callId: "second" },
                parts: [
                  { type: "interaction", question: { id: questions[1].id, state: "answered" } },
                ],
              },
            ],
          },
        ]);
        const terminal = answered.terminal;
        if (terminal?.type === EventType.RUN_FINISHED && terminal.outcome?.type === "interrupt") {
          expect(terminal.outcome.interrupts).toHaveLength(1);
        }
      } else {
        expect(answered.terminal?.type).toBe("RUN_FINISHED");
        expect(answered.terminal).not.toHaveProperty("outcome");
        expect(answered.view.turns[0]?.status).toBe("completed");
      }
    }
    const completed = await read();
    expect(completed.terminal).not.toHaveProperty("outcome");
    expect(samples).toBe(2);
  });
});
