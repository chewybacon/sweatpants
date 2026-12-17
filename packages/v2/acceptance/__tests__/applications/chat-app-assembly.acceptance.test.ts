import { createChatApp, defineEffect, defineTool } from "@sweatpan.ts/agent";
import { DEFAULT_CHAT_ERROR_MESSAGE } from "@sweatpan.ts/agent/internal";
import { z } from "zod";
import { configureFramework, createNodeChatApp } from "@sweatpan.ts/agent/node";
import { singleSampleStream, type ChatCommand, type ChatRunEvent } from "@sweatpan.ts/chat";
import type { ModelResponse } from "@sweatpan.ts/providers";
import { toolSample } from "@sweatpan.ts/tools/internal";
import {
  chatCommand,
  chatInteractionPartView,
  iterateChatInteractions,
} from "@sweatpan.ts/chat/wire";
import { defaultHttpChatEnvironment } from "@sweatpan.ts/chat-client";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams/client";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { createLatch } from "@sweatpan.ts/testing";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime((runtime) => {
  it(`${runtime.name}: chat HTTP ingress rejects invalid commands before acquisition and masks execution failures`, async () => {
    let opened = 0;
    let sampled = 0;
    const firstSample = createLatch<void>();
    const databases: DatabaseSync[] = [];
    const app = createChatApp(runtime, {
      id: "acceptance/http/1",
      system: "Test chat",
      tools: [],
      *openStore() {
        opened++;
        const db = new DatabaseSync(":memory:");
        databases.push(db);
        yield* runtime.composition.ensure(function* () {
          db.close();
        });
        return createSqliteConversationStore({
          connection: createNodeSqliteConnection(db),
          serializer: v8Serializer,
        });
      },
      *sampling() {
        sampled++;
        firstSample.resolve();
        throw new Error("secret-stack-detail");
      },
    });
    onTestFinished(async () => {
      await app.close();
      for (const db of databases) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
    });
    const command = { type: "message", command: crypto.randomUUID(), prompt: "Hello", after: null };
    for (const thread of ["", "bad/thread", "x".repeat(201)]) {
      const request = new Request("http://localhost/chat/thread");
      expect((await app.handlers.GET({ request, params: { thread } })).status).toBe(400);
      expect(
        (
          await app.handlers.POST({
            request: new Request(request, { method: "POST", body: JSON.stringify(command) }),
            params: { thread },
          })
        ).status,
      ).toBe(400);
    }
    const post = (body: string, headers = {}) =>
      app.handlers.POST({
        request: new Request("http://localhost/chat/thread", { method: "POST", body, headers }),
        params: { thread: "thread" },
      });
    expect((await post(JSON.stringify(command), { Origin: "https://evil.example" })).status).toBe(
      403,
    );
    expect((await post("{")).status).toBe(400);
    for (const invalid of [
      { ...command, command: "not-a-uuid" },
      { ...command, prompt: "   " },
      { ...command, prompt: "x".repeat(8001) },
    ]) {
      expect(chatCommand.safeParse(invalid).success).toBe(false);
      expect((await post(JSON.stringify(invalid))).status).toBe(400);
    }
    const unsupported = app.handlers.ANY();
    expect(unsupported.status).toBe(405);
    expect(unsupported.headers.get("Allow")).toBe("GET, POST");
    // A read belongs to its response: an unread, cancelled GET starts no work.
    const unreadRead = await app.handlers.GET({
      request: new Request("http://localhost/chat/thread"),
      params: { thread: "thread" },
    });
    await unreadRead.body!.cancel();
    expect({ opened, sampled }).toEqual({ opened: 0, sampled: 0 });
    // The server owns an admitted command: dropping its only reader does not stop it.
    const unread = await post(JSON.stringify(command));
    expect(unread.status).toBe(200);
    expect(unread.headers.get("Content-Type")).toContain("text/event-stream");
    expect(unread.headers.get("Cache-Control")).toBe("no-store");
    await unread.body!.cancel();
    await firstSample.promise;
    expect({ opened, sampled }).toEqual({ opened: 0, sampled: 1 });
    const failed = await post(JSON.stringify(command));
    const failedText = await failed.clone().text();
    expect(failedText).not.toContain("secret-stack-detail");
    const events: ChatRunEvent[] = [];
    await readDurableStreamResponse(failed, (item) => {
      events.push(item as ChatRunEvent);
    });
    expect(events.at(-1)).toEqual({ type: "error", message: DEFAULT_CHAT_ERROR_MESSAGE });
    expect(sampled).toBe(2);
    const read = await app.handlers.GET({
      request: new Request("http://localhost/chat/thread"),
      params: { thread: "thread" },
    });
    const readEvents: ChatRunEvent[] = [];
    const meta = await readDurableStreamResponse(read, (item) => {
      readEvents.push(item as ChatRunEvent);
    });
    expect(meta.closed).toBe(true);
    expect(readEvents.at(-1)).toMatchObject({ type: "finished", thread: "thread" });
    expect(sampled).toBe(2);
    // Physical shutdown joins server-owned work, then the app admits nothing.
    await app.close();
    expect((await post(JSON.stringify(command))).status).toBe(503);
    expect(
      (
        await app.handlers.GET({
          request: new Request("http://localhost/chat/thread"),
          params: { thread: "thread" },
        })
      ).status,
    ).toBe(503);
    expect(sampled).toBe(2);
    const question = {
      type: "interaction",
      id: "question",
      root: "root",
      execution: "child",
      program: "review/1",
      effect: "confirm",
      input: {},
    };
    expect(
      chatInteractionPartView.safeParse({ ...question, state: "open", blocking: true }).success,
    ).toBe(false);
    for (const state of ["blocked", "cancelled"]) {
      expect(chatInteractionPartView.safeParse({ ...question, state }).success).toBe(true);
    }
    expect(
      chatInteractionPartView.safeParse({
        ...question,
        state: "replied",
        outcome: { ok: true, value: true },
      }).success,
    ).toBe(true);
  });

  it(`${runtime.name}: a grandchild submission projects one interaction before and after replay`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "grandchild-tool-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const confirmLeaf = defineEffect({
      key: "acceptance/grandchild/confirm/1",
      context: z.object({ label: z.string() }).transform(({ label }) => label.toUpperCase()),
      response: z.object({ approved: z.boolean() }),
    });
    const leaf = defineTool("leaf_tool")
      .parameters(z.object({ label: z.string() }))
      .elicits({ confirmLeaf })
      .execute(function* (input, ctx) {
        const answer = yield* ctx.elicit.confirmLeaf(input);
        if (!answer.ok) {
          throw new Error("declined");
        }
        return { label: input.label, approved: answer.value.approved };
      });
    const middle = defineTool("middle_tool")
      .parameters(z.object({ label: z.string() }))
      .capabilities({ leaf })
      .execute(function* (input, ctx) {
        const result = yield* ctx.capabilities.leaf({ label: input.label });
        if (!result.ok) {
          throw new Error("leaf failed");
        }
        return { middle: result.value };
      });
    const outer = defineTool("outer_tool")
      .description("Calls middle which calls leaf")
      .parameters(z.object({ label: z.string() }))
      .capabilities({ middle })
      .execute(function* (input, ctx) {
        const result = yield* ctx.capabilities.middle({ label: input.label });
        if (!result.ok) {
          throw new Error("middle failed");
        }
        return { outer: result.value };
      });
    let samples = 0;
    const app = createChatApp(runtime, {
      id: "acceptance/grandchild/1",
      system: "Run nested tools",
      tools: [outer],
      *openStore() {
        const db = new DatabaseSync(join(dir, "grandchild.sqlite"));
        yield* runtime.composition.ensure(function* () {
          db.close();
        });
        return createSqliteConversationStore({
          connection: createNodeSqliteConnection(db),
          serializer: v8Serializer,
        });
      },
      *sampling() {
        return {
          stream: (request) =>
            singleSampleStream(function* () {
              samples++;
              const hasToolResult = request.history.some((m) => m.role === "tool");
              return {
                ok: true as const,
                value: {
                  model: { id: "scripted", api: "scripted", provider: "scripted" },
                  response: {
                    message: {
                      role: "assistant" as const,
                      content: hasToolResult
                        ? [{ type: "text" as const, text: "Grandchild approved!" }]
                        : [
                            {
                              type: "tool-call" as const,
                              toolCall: {
                                id: "call-outer",
                                name: "outer_tool",
                                input: { label: "deep" },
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
        };
      },
    });
    const run = (command: ChatCommand | null) =>
      runtime.start(() => app.createRun("deep-thread", command).run()).result;
    const initial = await run({
      type: "message",
      command: crypto.randomUUID(),
      prompt: "Run deep tool",
      after: null,
    });
    const interactions = [...iterateChatInteractions(initial.turns[0]!.messages[0]!.parts)];
    expect(interactions).toHaveLength(1);
    const interaction = interactions[0]!;
    expect(interaction).toMatchObject({
      state: "open",
      blocking: true,
      program: "leaf_tool",
      effect: confirmLeaf.id,
      input: { label: "deep" },
    });
    if (interaction.state !== "open") {
      throw new Error("Expected open grandchild interaction");
    }
    const reopened = await run(null);
    expect(reopened).toEqual(initial);
    const finished = await run({
      type: "answer",
      root: interaction.root,
      execution: interaction.execution,
      grant: interaction.grant,
      value: { approved: true },
    });
    expect(finished.turns[0]?.status).toBe("completed");
    const projected = [...iterateChatInteractions(finished.turns[0]!.messages[0]!.parts)];
    expect(projected).toEqual([
      {
        type: "interaction",
        root: interaction.root,
        execution: interaction.execution,
        id: interaction.id,
        program: interaction.program,
        effect: confirmLeaf.id,
        input: { label: "deep" },
        state: "replied",
        outcome: { ok: true, value: { approved: true } },
      },
    ]);
    expect(await run(null)).toEqual(finished);
    expect(finished.turns[0]?.messages.at(-1)?.parts).toEqual([
      { type: "text", text: "Grandchild approved!" },
    ]);
    expect(samples).toBe(2);
  });

  it(`${runtime.name}: createChatApp structured .samples() strips markdown JSON fences and returns invalid JSON as data`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "chat-app-sample-json-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const scoreTool = defineTool("fixture/score-tool/1")
      .named("score_tool")
      .parameters(z.object({ bad: z.boolean() }))
      .samples()
      .execute(function* (input, ctx) {
        if (input.bad) {
          const raw = yield* toolSample.call({
            prompt: "bad json",
            schema: { type: "object" },
          });
          return raw.ok ? { parsed: true } : { parsed: false, error: raw.error };
        }
        const parsed = yield* ctx.sample({
          prompt: "good fenced json",
          schema: z.object({ score: z.number() }),
        });
        return { parsed: true, score: parsed.score };
      });
    const app = createChatApp(runtime, {
      id: "acceptance/sample-json/1",
      system: "Score.",
      tools: [scoreTool],
      *openStore() {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        yield* runtime.composition.ensure(function* () {
          db.close();
        });
        return createSqliteConversationStore({
          connection: createNodeSqliteConnection(db),
          serializer: v8Serializer,
        });
      },
      *sampling() {
        return {
          stream(request) {
            return singleSampleStream(function* () {
              const nested = request.tools.length === 0;
              const lastTool = [...request.history].reverse().find((m) => m.role === "tool");
              const lastUser = [...request.history].reverse().find((m) => m.role === "user");
              const content: ModelResponse["message"]["content"] = nested
                ? [
                    {
                      type: "text",
                      text: String(lastUser?.content).includes("bad json")
                        ? "not valid json at all"
                        : '```json\n{"score": 99}\n```',
                    },
                  ]
                : lastTool
                  ? [{ type: "text", text: String(lastTool.content) }]
                  : [
                      {
                        type: "tool-call",
                        toolCall: {
                          id: `call-${request.history.length}`,
                          name: "score_tool",
                          input: { bad: String(lastUser?.content) === "bad" },
                          thoughtSignature: null,
                        },
                      },
                    ];
              return {
                ok: true as const,
                value: {
                  model: { id: "scripted", api: "scripted", provider: "scripted" },
                  response: {
                    message: { role: "assistant" as const, content },
                    source: null,
                    usage: null,
                    stopReason: null,
                    responseId: `resp-${crypto.randomUUID()}`,
                    errorMessage: null,
                  },
                },
              };
            });
          },
        };
      },
    });
    const okView = await runtime.start(() =>
      app
        .createRun("t1", {
          type: "message",
          command: crypto.randomUUID(),
          after: null,
          prompt: "good",
        })
        .run(),
    ).result;
    expect(okView.turns[0]?.status).toBe("completed");
    expect(okView.turns[0]?.messages.at(-1)?.parts).toEqual([
      { type: "text", text: JSON.stringify({ parsed: true, score: 99 }) },
    ]);

    const badView = await runtime.start(() =>
      app
        .createRun("t2", {
          type: "message",
          command: crypto.randomUUID(),
          after: null,
          prompt: "bad",
        })
        .run(),
    ).result;
    expect(badView.turns[0]?.status).toBe("completed");
    const badText = badView.turns[0]?.messages.at(-1)?.parts[0];
    expect(badText).toMatchObject({ type: "text" });
    expect(JSON.parse((badText as { text: string }).text)).toMatchObject({
      parsed: false,
      error: { code: "invalid-json" },
    });
  });
});

it("Node preset reads an empty nested SQLite file without resolving its deliberately invalid model", async () => {
  const directory = mkdtempSync(join(tmpdir(), "node-chat-read-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, "nested", "chat.sqlite");
  const app = createNodeChatApp(configureFramework({ database }), {
    id: "acceptance/node-read/1",
    model: "invalid-model",
    system: "Test",
    tools: [],
  });
  const response = await app.handlers.GET({
    request: new Request("http://localhost/chat/thread"),
    params: { thread: "thread" },
  });
  const events: ChatRunEvent[] = [];
  const meta = await readDurableStreamResponse(response, (item) => {
    events.push(item as ChatRunEvent);
  });
  expect(meta.closed).toBe(true);
  expect(events.at(-1)).toMatchObject({
    type: "finished",
    thread: "thread",
    view: { turns: [], latest: null },
  });
  expect(existsSync(database)).toBe(true);
  expect(() => defaultHttpChatEnvironment()).not.toThrow();
});

forEachRuntime((runtime) => {
  it(`${runtime.name}: catalog rejects malformed and unknown model slugs before inference`, async () => {
    await expect(createPiAiCatalogProvider(runtime, "no-slash")).rejects.toThrow("provider/model");
    await expect(createPiAiCatalogProvider(runtime, "openai/does-not-exist")).rejects.toThrow(
      "catalog",
    );
  });
});
