import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { defineAgent } from "@sweatpan.ts/agent/internal";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool } from "@sweatpan.ts/tools";
import {
  singleSampleStream,
  type ChatCommand,
  type ChatLoopRequest,
  type ChatRunEvent,
} from "@sweatpan.ts/chat";
import { chatView, iterateChatPartQuestions } from "@sweatpan.ts/chat/wire";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams/client";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

const confirmInput = z.object({ offered: z.array(z.string()) });
const confirmResponse = z.object({ selected: z.string() });
const confirm = defineEffect({
  key: "review/confirm/1",
  context: confirmInput,
  response: confirmResponse,
});
const privateReview = defineTool("demo/private-review/1")
  .parameters(z.object({}))
  .elicits({ confirm })
  .execute(function* (_, ctx) {
    const answer = yield* ctx.elicit("confirm", { offered: ["approved"] });
    if (!answer.ok) {
      throw new Error("Review denied");
    }
    return { selected: answer.value.selected };
  });
const review = defineTool("demo/review/2")
  .named("review_item")
  .description("Review item")
  .parameters(z.object({}))
  .capabilities({ privateReview })
  .execute(function* (_, ctx) {
    const result = yield* ctx.capabilities.privateReview({});
    if (!result.ok) {
      throw new Error("Child failed");
    }
    return result.value;
  });

forEachRuntime((runtime) => {
  it(`${runtime.name}: aliased tools route private child answers through scoped domain middleware`, async () => {
    expect(() =>
      defineAgent({
        tools: [
          { ...review, name: "dup" },
          { ...privateReview, name: "dup" },
        ],
      }),
    ).toThrow();
    expect(() => defineAgent({ tools: [{ ...review, name: "  " }] })).toThrow();
    expect(() =>
      defineAgent({
        tools: [
          { ...review, name: "one" },
          { ...review, name: "two" },
        ],
      }),
    ).toThrow();
    const directory = mkdtempSync(join(tmpdir(), "chat-middleware-"));
    const connections: DatabaseSync[] = [];
    const requests: ChatLoopRequest[] = [];
    let domainRejections = 0;
    const app = createAcceptanceChatApp(
      runtime,
      {
        id: "acceptance/review/1",
        system: "Review the item",
        tools: [review],
        *configureConversation(conversation) {
          yield* conversation.around({
            *respond([input], next) {
              const open = yield* conversation.operations.interactions(input.root);
              const question = open.find(
                (item) =>
                  item.execution === input.execution &&
                  item.grant.requestId === input.grant.requestId &&
                  item.grant.resolutionId === input.grant.resolutionId,
              );
              // Structural validation remains owned by the declared response schema.
              const parsed = input.outcome.ok
                ? confirmResponse.safeParse(input.outcome.value)
                : undefined;
              if (
                question &&
                parsed?.success &&
                !confirmInput.parse(question.input).offered.includes(parsed.data.selected)
              ) {
                domainRejections++;
                throw new Error("Selection not offered");
              }
              return yield* next(input);
            },
          });
        },
      },
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => ({
        stream: (request) =>
          singleSampleStream(function* () {
            requests.push(structuredClone(request));
            return {
              ok: true as const,
              value: {
                model: { id: "scripted", api: "scripted", provider: "scripted" },
                response: {
                  message: {
                    role: "assistant" as const,
                    content: request.history.some((entry) => entry.role === "tool")
                      ? [{ type: "text" as const, text: "Review complete" }]
                      : [
                          {
                            type: "tool-call" as const,
                            toolCall: {
                              id: "review-call",
                              name: "review_item",
                              input: {},
                              thoughtSignature: null,
                            },
                          },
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
    );
    onTestFinished(() => {
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      rmSync(directory, { recursive: true, force: true });
    });
    async function send(command: ChatCommand | null) {
      const context = {
        request: new Request(
          "http://localhost/review/thread",
          command ? { method: "POST", body: JSON.stringify(command) } : undefined,
        ),
        params: { thread: "thread" },
      };
      const response = await (command ? app.handlers.POST(context) : app.handlers.GET(context));
      const events: ChatRunEvent[] = [];
      await readDurableStreamResponse(response, (item) => {
        events.push(item as ChatRunEvent);
      });
      return events;
    }
    const initial = await send({
      type: "message",
      command: crypto.randomUUID(),
      prompt: "Review",
      after: null,
    });
    const finishedInitial = initial.find((event) => event.type === "finished");
    const view = chatView.parse(finishedInitial?.view);
    const tool = view.turns[0].messages[0].parts.find((part) => part.type === "tool");
    expect(requests[0].tools).toMatchObject([{ name: "review_item", description: "Review item" }]);
    if (!tool) {
      throw new Error("Missing tool");
    }
    expect(tool.parts).toMatchObject([
      {
        type: "tool",
        name: privateReview.id,
        invocation: { kind: "owned" },
        state: "running",
        parts: [{ type: "interaction", question: { program: privateReview.id, state: "open" } }],
      },
    ]);
    const [question] = [...iterateChatPartQuestions(tool.parts)];
    expect(question.program).toBe(privateReview.id);
    expect(question.state).toBe("open");
    if (question.state !== "open") {
      throw new Error("Missing open question");
    }
    const answer = {
      type: "answer" as const,
      root: question.root,
      execution: question.execution,
      grant: question.grant,
    };
    expect((await send({ ...answer, value: { selected: 123 } })).at(-1)?.type).toBe("error");
    expect(domainRejections).toBe(0);
    expect((await send({ ...answer, value: { selected: "unoffered" } })).at(-1)?.type).toBe(
      "error",
    );
    expect(domainRejections).toBe(1);
    const reopened = await send(null);
    const finishedReopened = reopened.find((event) => event.type === "finished");
    expect(chatView.parse(finishedReopened?.view)).toEqual(view);
    expect(requests).toHaveLength(1);
    const complete = await send({ ...answer, value: { selected: "approved" } });
    expect(complete.at(-1)).toMatchObject({ type: "finished" });
    const finishedComplete = complete.find((event) => event.type === "finished");
    const final = chatView.parse(finishedComplete?.view);
    expect(final.turns[0].status).toBe("completed");
    expect(final.turns[0].messages[0].parts.find((part) => part.type === "tool")).toMatchObject({
      result: { selected: "approved" },
    });
    expect(requests[1].history.find((entry) => entry.role === "tool")).toMatchObject({
      content: JSON.stringify({ selected: "approved" }),
    });
    expect(requests).toHaveLength(2);
  });
});
