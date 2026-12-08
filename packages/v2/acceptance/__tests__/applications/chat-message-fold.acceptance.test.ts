import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createChatApp, createChatHttpServer } from "@sweatpan.ts/agent";
import { createChatRun } from "@sweatpan.ts/agent/internal";
import { configureFramework, createNodeChatApp } from "@sweatpan.ts/agent/node";
import {
  formatDurableStreamControlEvent,
  formatDurableStreamDataEvent,
  formatStreamOffset,
} from "@sweatpan.ts/durable-streams/client";
import {
  createHttpChatClient,
  type ChatMessage,
  type HttpChatEnvironment,
  type TextPart,
  type ToolPart,
} from "@sweatpan.ts/chat-client";
import { createProviderChatSampling, drainSample, singleSampleStream } from "@sweatpan.ts/chat";
import { defineEffect } from "@sweatpan.ts/core";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { createBufferedSignal, type Runtime } from "@sweatpan.ts/runtime";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { defineTool } from "@sweatpan.ts/tools";
import { playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { responsesServer } from "../../examples/openai-responses-server.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    },
  };
}

function handlerFetch(handlers: {
  GET(context: { request: Request; params: { thread: string } }): Promise<Response>;
  POST(context: { request: Request; params: { thread: string } }): Promise<Response>;
}): typeof globalThis.fetch {
  return async (input, init) => {
    const request = new Request(new URL(String(input), "http://localhost"), init);
    const params = { thread: new URL(request.url).pathname.split("/").at(-1)! };
    return request.method === "GET"
      ? handlers.GET({ request, params })
      : handlers.POST({ request, params });
  };
}

// TC-001: Multi-sample Markdown + text/tool/text ordering + completed null result + cold reopen
it("TC-001: multi-sample text/tool/text ordering, completed null result, snapshot stability, and SQLite cold reopen", async () => {
  const lookup = defineTool("lookup")
    .description("Look up a status that may be null")
    .parameters(z.object({}))
    .execute(function* () {
      return null;
    });
  const server = await responsesServer(
    {
      parts: [
        { type: "text", chunks: ["Before "] },
        { type: "tool", name: "lookup", callId: "call_alpha" },
        { type: "text", chunks: [" after"] },
      ],
    },
    { text: ["Done."] },
  );
  vi.stubEnv("OPENAI_BASE_URL", server.baseUrl);
  const dir = await mkdtemp(join(tmpdir(), "fold-tc001-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const framework = configureFramework({ database: join(dir, "chat.sqlite") });
  const config = {
    id: "fold/tc001/1",
    system: "System instructions stay private",
    model: "openai/gpt-4o-mini",
    tools: [lookup],
  };
  let app = createNodeChatApp(framework, config);
  const { storage } = memoryStorage();
  const connect = () =>
    createHttpChatClient(
      { endpoint: "/chat", tools: [lookup] },
      { storage, fetch: handlerFetch(app.handlers) },
    );

  const client = connect();
  onTestFinished(() => client.disconnect());
  await client.connect();
  await client.submit("Check status");

  const snap = client.getSnapshot();
  // Reading messages twice on the same snapshot is side-effect-free and snapshot-stable (REQ-001)
  expect(snap.messages).toBe(snap.messages);
  expect(snap.messages).toHaveLength(3);
  expect(server.requests).toHaveLength(2);

  const [user, firstAssistant, secondAssistant] = snap.messages;
  expect(user).toEqual({
    id: snap.view!.turns[0]!.command,
    role: "user",
    parts: [{ type: "text", text: "Check status" }],
  });
  expect(firstAssistant).toMatchObject({
    id: snap.view!.turns[0]!.messages[0]!.id,
    role: "assistant",
    parts: [
      { type: "text", text: "Before " },
      {
        type: "tool",
        name: "lookup",
        invocation: { kind: "model", callId: "call_alpha|fc_2" },
        state: "completed",
        result: null,
        parts: [],
      },
      { type: "text", text: " after" },
    ],
  });
  expect(Object.keys(firstAssistant!.parts[0]!)).toEqual(["type", "text"]);
  expect(secondAssistant).toEqual({
    id: snap.view!.turns[0]!.messages[1]!.id,
    role: "assistant",
    parts: [{ type: "text", text: "Done." }],
  });

  // Compile-time narrowing checks (REQ-001, REQ-004)
  if (user!.role === "user") {
    expectTypeOf(user!.parts).toEqualTypeOf<readonly TextPart[]>();
  }
  const toolPart = firstAssistant!.role === "assistant" ? firstAssistant!.parts[1]! : undefined;
  if (toolPart?.type === "tool") {
    // @ts-expect-error result is unavailable before narrowing ToolState to "completed"
    void toolPart.result;
    if (toolPart.state === "completed") {
      expectTypeOf(toolPart.result).toEqualTypeOf<unknown>();
    }
  }

  client.disconnect();
  // Reopen with invalid model to prove zero provider calls on cold reopen (REQ-002, REQ-011)
  app = createNodeChatApp(framework, { ...config, model: "invalid/unknown" });
  const reopened = connect();
  onTestFinished(() => reopened.disconnect());
  await reopened.connect();
  expect(reopened.getSnapshot().messages).toEqual(snap.messages);
  expect(server.requests).toHaveLength(2);
});

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  // TC-002: Tool lifecycle states (pending, running, completed, cancelled) and failure non-fabrication
  it(`${runtime.name}: TC-002 tool lifecycle states and transport failure non-fabrication`, async () => {
    const confirm = defineEffect({
      key: "fold/tc002/confirm/1",
      context: z.object({ prompt: z.string() }),
      response: z.object({ ok: z.boolean() }),
    });
    const gated = defineTool("gated_tool")
      .description("Tool that waits for an elicit")
      .parameters(z.object({}))
      .elicits({ confirm })
      .execute(function* (_input, ctx) {
        const answer = yield* ctx.elicit("confirm", { prompt: "Proceed?" });
        if (!answer.ok) {
          throw new Error("Denied");
        }
        return { accepted: answer.value.ok, items: [1, 2] };
      });

    // 1. Pre-acquisition (pending) and cancelled states via valid wire view through real SSE + decoder
    let mode: "pending" | "cancelled" = "pending";
    const { handlers: syntheticHandlers } = createChatHttpServer(runtime, {
      createRun(thread, command) {
        return createChatRun(runtime, {
          thread,
          command,
          *execute() {
            return {
              thread,
              latest: "turn-1",
              turns: [
                {
                  execution: "turn-1",
                  command: "cmd-1",
                  prompt: "Run gated",
                  status: mode === "cancelled" ? "cancelled" : "running",
                  messages: [
                    {
                      role: "assistant",
                      id: "msg-1",
                      parts: [
                        mode === "pending"
                          ? {
                              type: "tool",
                              name: "gated_tool",
                              invocation: { kind: "model", callId: "call_1" },
                              state: "pending",
                              parts: [],
                            }
                          : {
                              type: "tool",
                              name: "gated_tool",
                              invocation: { kind: "model", callId: "call_1" },
                              state: "cancelled",
                              parts: [],
                            },
                      ],
                    },
                  ],
                },
              ],
            };
          },
        });
      },
    });
    const synthClient = createHttpChatClient(
      { endpoint: "/synth", tools: [gated] },
      { storage: memoryStorage().storage, fetch: handlerFetch(syntheticHandlers) },
    );
    onTestFinished(() => synthClient.disconnect());
    await synthClient.connect();
    const pendingTool = synthClient.getSnapshot().messages[1]!.parts[0] as ToolPart;
    expect(pendingTool).toEqual({
      type: "tool",
      id: "call_1",
      name: "gated_tool",
      invocation: { kind: "model", callId: "call_1" },
      state: "pending",
      phase: "starting",
      parts: [],
    });
    expect("result" in pendingTool).toBe(false);

    mode = "cancelled";
    await synthClient.refresh();
    const cancelledTool = synthClient.getSnapshot().messages[1]!.parts[0] as ToolPart;
    expect(cancelledTool).toEqual({
      type: "tool",
      id: "call_1",
      name: "gated_tool",
      invocation: { kind: "model", callId: "call_1" },
      state: "cancelled",
      phase: "cancelled",
      parts: [],
    });
    expect("result" in cancelledTool).toBe(false);

    // 2. Real running -> transport failure (non-fabrication) -> completed with raw object result
    const dir = await mkdtemp(join(tmpdir(), "fold-tc002-"));
    const connections: DatabaseSync[] = [];
    onTestFinished(async () => {
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      await rm(dir, { recursive: true, force: true });
    });
    const app = createAcceptanceChatApp(
      runtime,
      { id: "fold/tc002/real/1", system: "Run tools", tools: [gated] },
      () => {
        const db = new DatabaseSync(join(dir, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => ({
        stream: (request) =>
          singleSampleStream(function* () {
            const hasResult = request.history.some((entry) => entry.role === "tool");
            return {
              ok: true as const,
              value: {
                model: { id: "scripted", api: "scripted", provider: "scripted" },
                response: {
                  message: {
                    role: "assistant" as const,
                    content: hasResult
                      ? [{ type: "text" as const, text: "All done" }]
                      : [
                          {
                            type: "tool-call" as const,
                            toolCall: {
                              id: "call_gated",
                              name: "gated_tool",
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

    let failNextFetch = false;
    const realFetch = handlerFetch(app.handlers);
    const client = createHttpChatClient(
      { endpoint: "/tc002", tools: [gated] },
      {
        storage: memoryStorage().storage,
        async fetch(input, init) {
          if (failNextFetch) {
            failNextFetch = false;
            throw new Error("Simulated observation outage");
          }
          return realFetch(input, init);
        },
      },
    );
    onTestFinished(() => client.disconnect());
    await client.connect();
    await client.submit("Start");

    const runningTool = client.getSnapshot().messages[1]!.parts[0] as ToolPart;
    expect(runningTool.state).toBe("running");
    expect("result" in runningTool).toBe(false);
    expect(runningTool.parts).toHaveLength(1);
    const interaction = runningTool.parts[0]!;
    expect(interaction.type).toBe("interaction");

    // Trigger observation failure; running tool MUST NOT become completed with a fabricated result
    failNextFetch = true;
    await client.refresh();
    expect(client.getSnapshot().error).toContain("Simulated observation outage");
    const afterOutage = client.getSnapshot().messages[1]!.parts[0] as ToolPart;
    expect(afterOutage.state).toBe("running");
    expect("result" in afterOutage).toBe(false);

    // Answer and verify same single ToolPart transitions to completed with raw object result
    if (interaction.type === "interaction") {
      await interaction.question.respond({ ok: true });
    }
    const completedTool = client.getSnapshot().messages[1]!.parts[0] as ToolPart;
    expect(completedTool).toMatchObject({
      type: "tool",
      name: "gated_tool",
      invocation: { kind: "model", callId: "call_gated" },
      state: "completed",
      result: { accepted: true, items: [1, 2] },
    });
  });

  // TC-003: Nested owned tools, parallel offers answered out of order, repeated pickMove offers, stale callback rejection, no serialized callbacks
  it(`${runtime.name}: TC-003 nested owned tools, out-of-order parallel answers, repeated pickMove, and stale grant isolation`, async () => {
    const pickChoice = defineEffect({
      key: "fold/tc003/pick/1",
      context: z.object({ slot: z.string() }),
      response: z.object({ value: z.string() }),
    });
    const childA = defineTool("fold/tc003/child-a/1")
      .parameters(z.object({}))
      .elicits({ pickChoice })
      .execute(function* (_input, ctx) {
        const res = yield* ctx.elicit("pickChoice", { slot: "A" });
        if (!res.ok) {
          throw new Error("Denied");
        }
        return { chosen: res.value.value };
      });
    const childB = defineTool("fold/tc003/child-b/1")
      .parameters(z.object({}))
      .elicits({ pickChoice })
      .execute(function* (_input, ctx) {
        const res = yield* ctx.elicit("pickChoice", { slot: "B" });
        if (!res.ok) {
          throw new Error("Denied");
        }
        return { chosen: res.value.value };
      });
    const parentA = defineTool("parent_a")
      .description("Runs owned child A")
      .parameters(z.object({}))
      .capabilities({ childA })
      .execute(function* (_input, ctx) {
        const a = yield* ctx.capabilities.childA({});
        if (!a.ok) {
          throw new Error("Child A failed");
        }
        return { a: a.value };
      });
    const parentB = defineTool("parent_b")
      .description("Runs owned child B")
      .parameters(z.object({}))
      .capabilities({ childB })
      .execute(function* (_input, ctx) {
        const b = yield* ctx.capabilities.childB({});
        if (!b.ok) {
          throw new Error("Child B failed");
        }
        return { b: b.value };
      });

    const dir = await mkdtemp(join(tmpdir(), "fold-tc003-"));
    const connections: DatabaseSync[] = [];
    onTestFinished(async () => {
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      await rm(dir, { recursive: true, force: true });
    });
    const app = createAcceptanceChatApp(
      runtime,
      {
        id: "fold/tc003/1",
        system: "Coordinate games and pickers",
        tools: [playTtt, parentA, parentB],
      },
      () => {
        const db = new DatabaseSync(join(dir, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => ({
        stream: (request) =>
          singleSampleStream(function* () {
            const hasResult = request.history.some((entry) => entry.role === "tool");
            const prompt = request.history.find((entry) => entry.role === "user")?.content;
            return {
              ok: true as const,
              value: {
                model: { id: "scripted", api: "scripted", provider: "scripted" },
                response: {
                  message: {
                    role: "assistant" as const,
                    content: hasResult
                      ? [{ type: "text" as const, text: "Completed" }]
                      : prompt === "Play"
                        ? [
                            {
                              type: "tool-call" as const,
                              toolCall: {
                                id: "call_ttt",
                                name: "play_ttt",
                                input: {},
                                thoughtSignature: null,
                              },
                            },
                          ]
                        : [
                            {
                              type: "tool-call" as const,
                              toolCall: {
                                id: "call_parent_a",
                                name: "parent_a",
                                input: {},
                                thoughtSignature: null,
                              },
                            },
                            {
                              type: "tool-call" as const,
                              toolCall: {
                                id: "call_parent_b",
                                name: "parent_b",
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

    const wireFrames: string[] = [];
    const baseFetch = handlerFetch(app.handlers);
    const capturingFetch: typeof globalThis.fetch = async (input, init) => {
      const response = await baseFetch(input, init);
      const clone = response.clone();
      wireFrames.push(await clone.text());
      return response;
    };
    const { storage } = memoryStorage();
    const client = createHttpChatClient(
      {
        endpoint: "/tc003",
        tools: [playTtt, parentA, parentB, childA, childB],
      },
      { storage, fetch: capturingFetch },
    );
    onTestFinished(() => client.disconnect());
    await client.connect();

    // Part A: repeated pickMove offers + stale callback rejection (REQ-005, REQ-010)
    await client.submit("Play");
    const firstGame = client.getSnapshot().messages[1]!.parts[0] as ToolPart;
    expect(firstGame.parts).toHaveLength(1);
    const firstOffer = firstGame.parts[0]!;
    if (firstOffer.type !== "interaction") {
      throw new Error("Expected interaction");
    }
    const staleRespond = firstOffer.question.respond;
    await staleRespond({ position: 0 });

    const secondGame = client.getSnapshot().messages[1]!.parts[0] as ToolPart;
    expect(secondGame.parts).toHaveLength(2);
    expect(secondGame.parts[0]).toMatchObject({
      type: "interaction",
      question: { state: "answered", outcome: { ok: true, value: { position: 0 } } },
    });
    expect(secondGame.parts[1]).toMatchObject({
      type: "interaction",
      question: { state: "pending", canRespond: true },
    });

    // Invoking stale respond from offer 1 must NOT answer offer 2
    await staleRespond({ position: 4 });
    const afterStale = client.getSnapshot().messages[1]!.parts[0] as ToolPart;
    expect(afterStale.parts).toHaveLength(2);
    expect(afterStale.parts[1]).toMatchObject({
      type: "interaction",
      question: { state: "pending", canRespond: true },
    });

    // Part B: two parallel nested pickers answered out of order + reopen (REQ-003, REQ-005)
    await client.newThread();
    await client.submit("Parallel");
    const assistant = client.getSnapshot().messages[1]!;
    expect(assistant.role).toBe("assistant");
    expect(assistant.parts).toHaveLength(2);
    const [toolA, toolB] = assistant.parts as [ToolPart, ToolPart];
    expect(toolA.invocation).toEqual({ kind: "model", callId: "call_parent_a" });
    expect(toolB.invocation).toEqual({ kind: "model", callId: "call_parent_b" });
    expect(toolA.parts).toHaveLength(1);
    expect(toolB.parts).toHaveLength(1);
    const nestedA = toolA.parts[0]!;
    const nestedB = toolB.parts[0]!;
    if (nestedA.type !== "tool" || nestedB.type !== "tool") {
      throw new Error("Expected nested owned tools inside each parallel parent");
    }
    expect(nestedA.name).toBe(childA.id);
    expect(nestedA.invocation.kind).toBe("owned");
    expect(nestedB.name).toBe(childB.id);
    expect(nestedB.invocation.kind).toBe("owned");
    expect(nestedA.parts).toHaveLength(1);
    expect(nestedB.parts).toHaveLength(1);

    // Answer second nested picker (B) first
    const offerB = nestedB.parts[0]!;
    if (offerB.type !== "interaction") {
      throw new Error("Expected child B interaction");
    }
    await offerB.question.respond({ value: "from-B" });

    // Reopen in a fresh client and verify parentage, sibling order, and states are preserved
    client.disconnect();
    const reopened = createHttpChatClient(
      {
        endpoint: "/tc003",
        tools: [playTtt, parentA, parentB, childA, childB],
      },
      { storage, fetch: baseFetch },
    );
    onTestFinished(() => reopened.disconnect());
    await reopened.connect();
    const reopenedAssistant = reopened.getSnapshot().messages[1]!;
    expect(reopenedAssistant.parts).toHaveLength(2);
    const [reopenedParentA, reopenedParentB] = reopenedAssistant.parts as [ToolPart, ToolPart];
    expect(reopenedParentA).toMatchObject({
      type: "tool",
      name: "parent_a",
      invocation: { kind: "model", callId: "call_parent_a" },
      state: "running",
      parts: [
        {
          type: "tool",
          name: childA.id,
          invocation: nestedA.invocation,
          state: "running",
          parts: [{ type: "interaction", question: { state: "pending", canRespond: true } }],
        },
      ],
    });
    expect(reopenedParentB).toMatchObject({
      type: "tool",
      name: "parent_b",
      invocation: { kind: "model", callId: "call_parent_b" },
      state: "completed",
      result: { b: { chosen: "from-B" } },
      parts: [
        {
          type: "tool",
          name: childB.id,
          invocation: nestedB.invocation,
          state: "completed",
          result: { chosen: "from-B" },
          parts: [
            {
              type: "interaction",
              question: {
                state: "answered",
                outcome: { ok: true, value: { value: "from-B" } },
              },
            },
          ],
        },
      ],
    });

    // Wire JSON never serializes local actions (REQ-010)
    expect(wireFrames.join("\n")).not.toContain('"respond"');
    expect(wireFrames.join("\n")).not.toContain('"decline"');
  });

  // TC-004: Disposable preview, identical chunks, ID-less provider, private sampling isolation, atomic replacement
  it(`${runtime.name}: TC-004 disposable preview, identical chunks, ID-less provider, private sampling isolation, and atomic handoff`, async () => {
    const privateTipEffect = defineEffect({
      key: "fold/tc004/private-tip/1",
      context: z.object({ topic: z.string() }),
      response: z.string(),
    });
    const privateSampler = defineTool("private_helper")
      .description("Runs a private sample before returning")
      .parameters(z.object({}))
      .capabilities({ privateTip: privateTipEffect })
      .execute(function* (_input, ctx) {
        const tip = yield* ctx.capabilities.privateTip({ topic: "secret" });
        if (!tip.ok) {
          throw new Error("Private sample failed");
        }
        return { tip: tip.value };
      });

    const chunk1Gate = deferred();
    const chunk2Gate = deferred();
    const server = await responsesServer(
      {
        omitResponseId: true,
        parts: [
          {
            type: "text",
            chunks: [
              { delta: "ha", wait: chunk1Gate.promise },
              { delta: "ha", wait: chunk2Gate.promise },
            ],
          },
          { type: "tool", name: "private_helper", callId: "call_priv" },
        ],
      },
      // Private tool sample (should NEVER surface as assistant message or preview)
      { omitResponseId: true, text: ["private ", "secret"] },
      // Second visible sample
      { omitResponseId: true, text: ["Final"] },
    );

    const dir = await mkdtemp(join(tmpdir(), "fold-tc004-"));
    const connections: DatabaseSync[] = [];
    onTestFinished(async () => {
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      await rm(dir, { recursive: true, force: true });
    });

    const app = createAcceptanceChatApp(
      runtime,
      {
        id: "fold/tc004/1",
        system: "Be helpful",
        tools: [privateSampler],
        *effects({ effects, sampling }) {
          yield* effects.install(privateTipEffect, function* ({ topic }) {
            const res = yield* drainSample(
              sampling.stream({
                round: 0,
                tools: [],
                history: [{ role: "user", content: `Private tip for ${topic}` }],
              }),
            );
            if (!res.ok) {
              throw new Error("Private sample failed");
            }
            return {
              ok: true,
              value: res.value.response.message.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join(""),
            };
          });
        },
      },
      () => {
        const db = new DatabaseSync(join(dir, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => {
        const { model, provider } = await createPiAiCatalogProvider(
          runtime,
          "openai/gpt-4o-mini",
          server.baseUrl,
        );
        return createProviderChatSampling(model, provider);
      },
    );

    const { storage } = memoryStorage();
    const client = createHttpChatClient(
      { endpoint: "/tc004", tools: [privateSampler] },
      { storage, fetch: handlerFetch(app.handlers) },
    );
    onTestFinished(() => client.disconnect());
    await client.connect();

    const observedSnapshots: (readonly ChatMessage[])[] = [];
    const sawChunk1 = deferred();
    const sawChunk2 = deferred();
    const unsubscribe = client.subscribe(() => {
      const msgs = client.getSnapshot().messages;
      observedSnapshots.push(msgs);
      const assistantTexts = msgs
        .filter((m) => m.role === "assistant")
        .flatMap((m) => m.parts.filter((p) => p.type === "text").map((p) => p.text));
      if (assistantTexts.includes("ha")) {
        sawChunk1.resolve();
      }
      if (assistantTexts.includes("haha")) {
        sawChunk2.resolve();
      }
    });

    const submission = client.submit("Go");
    chunk1Gate.resolve();
    await sawChunk1.promise;
    chunk2Gate.resolve();
    await sawChunk2.promise;
    await submission;
    unsubscribe();

    // No snapshot ever leaked private tool sampling text or duplicated a message ID (REQ-006, REQ-007)
    for (const msgs of observedSnapshots) {
      const ids = msgs.map((m) => m.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const m of msgs) {
        for (const p of m.parts) {
          if (p.type === "text") {
            expect(p.text).not.toContain("private");
            expect(p.text).not.toContain("secret");
          }
        }
      }
    }

    const final = client.getSnapshot().messages;
    expect(final).toHaveLength(3);
    expect(final[1]).toMatchObject({
      role: "assistant",
      parts: [
        { type: "text", text: "haha" },
        {
          type: "tool",
          name: "private_helper",
          invocation: { kind: "model", callId: "call_priv|fc_2" },
          state: "completed",
          result: { tip: "private secret" },
        },
      ],
    });
    expect(final[2]).toMatchObject({
      role: "assistant",
      parts: [{ type: "text", text: "Final" }],
    });

    // Repeated refresh is idempotent (REQ-007)
    await client.refresh();
    expect(client.getSnapshot().messages).toEqual(final);

    // Cold reopen renders completed text without streaming deltas (REQ-006)
    client.disconnect();
    const reopened = createHttpChatClient(
      { endpoint: "/tc004", tools: [privateSampler] },
      { storage, fetch: handlerFetch(app.handlers) },
    );
    onTestFinished(() => reopened.disconnect());
    await reopened.connect();
    expect(reopened.getSnapshot().messages).toEqual(final);
  });

  // TC-005: Disconnect and thread switch discard obsolete previews and ignore late frames (Negative)
  it(`${runtime.name}: TC-005 disconnect and thread switch discard previews and ignore late frames`, async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let firstGetDone = false;
    const previewSent = deferred();

    const fetchSeam: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const thread = url.pathname.split("/").at(-1)!;
      if (init?.method !== "POST") {
        const view = { thread, latest: null, turns: [] };
        const body = [
          formatDurableStreamDataEvent([{ type: "finished", thread, runId: "r1", view }]),
          formatDurableStreamControlEvent({
            streamNextOffset: formatStreamOffset(1),
            streamClosed: true,
            upToDate: true,
          }),
        ].join("");
        firstGetDone = true;
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(
            encoder.encode(
              formatDurableStreamDataEvent([
                { type: "text-delta", messageId: "m-preview", delta: "Working..." },
              ]),
            ),
          );
          previewSent.resolve();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const { storage } = memoryStorage();
    const client = createHttpChatClient(
      { endpoint: "/tc005", tools: [] },
      { storage, fetch: fetchSeam },
    );
    onTestFinished(() => client.disconnect());
    await client.connect();
    expect(firstGetDone).toBe(true);

    const sawPreview = deferred();
    const unsub = client.subscribe(() => {
      if (
        client
          .getSnapshot()
          .messages.some(
            (m) =>
              m.role === "assistant" &&
              m.parts.some((p) => p.type === "text" && p.text === "Working..."),
          )
      ) {
        sawPreview.resolve();
      }
    });
    const submitPromise = client.submit("Draft");
    await previewSent.promise;
    await sawPreview.promise;
    unsub();

    // Disconnect before acceptance: preview must immediately disappear
    client.disconnect();
    await submitPromise;
    expect(client.getSnapshot().messages.some((m) => m.role === "assistant")).toBe(false);

    // Late frame on old controller must not restore preview
    try {
      streamController?.enqueue(
        encoder.encode(
          formatDurableStreamDataEvent([
            { type: "text-delta", messageId: "m-preview", delta: " stale" },
          ]),
        ),
      );
    } catch {
      // Stream already cancelled by abort
    }
    expect(client.getSnapshot().messages.some((m) => m.role === "assistant")).toBe(false);

    // Reconnect shows no saved partial assistant reply
    await client.connect();
    expect(client.getSnapshot().messages.some((m) => m.role === "assistant")).toBe(false);

    // Thread switch: create a second thread and verify thread B stays completely clean
    await client.newThread();
    expect(client.getSnapshot().messages).toEqual([]);
  });

  // TC-006: Optimistic prompt reconciliation, lost POST ack, retry idempotence, duplicate prompt text, no user row for answers
  it(`${runtime.name}: TC-006 optimistic prompt overlay, lost ack reconciliation, retry idempotence, and duplicate prompts`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "fold-tc006-"));
    const connections: DatabaseSync[] = [];
    onTestFinished(async () => {
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      await rm(dir, { recursive: true, force: true });
    });

    const app = createAcceptanceChatApp(
      runtime,
      { id: "fold/tc006/1", system: "Reply briefly", tools: [playTtt] },
      () => {
        const db = new DatabaseSync(join(dir, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => ({
        stream: (request) =>
          singleSampleStream(function* () {
            const prompts = request.history.filter((entry) => entry.role === "user");
            const lastPrompt = prompts.at(-1)?.content;
            return {
              ok: true as const,
              value: {
                model: { id: "scripted", api: "scripted", provider: "scripted" },
                response: {
                  message: {
                    role: "assistant" as const,
                    content:
                      lastPrompt === "Play"
                        ? [
                            {
                              type: "tool-call" as const,
                              toolCall: {
                                id: "call_game",
                                name: "play_ttt",
                                input: {},
                                thoughtSignature: null,
                              },
                            },
                          ]
                        : [{ type: "text" as const, text: `Reply ${prompts.length}` }],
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

    const baseFetch = handlerFetch(app.handlers);
    let dropFirstPostAck = true;
    const postStarted = deferred();
    const releasePost = deferred();
    const environment: HttpChatEnvironment = {
      storage: memoryStorage().storage,
      async fetch(input, init) {
        if (init?.method === "POST" && dropFirstPostAck) {
          dropFirstPostAck = false;
          postStarted.resolve();
          await releasePost.promise;
          const response = await baseFetch(input, init);
          // Let server commit, then drop confirmation before client reads it
          await response.text();
          throw new Error("Connection reset before confirmation");
        }
        return baseFetch(input, init);
      },
    };

    const client = createHttpChatClient({ endpoint: "/tc006", tools: [playTtt] }, environment);
    onTestFinished(() => client.disconnect());
    await client.connect();

    // 1. Provisional user row appears before server observation
    const submitPromise = client.submit("Hello");
    await postStarted.promise;
    const provisional = client.getSnapshot();
    expect(provisional.pending?.type).toBe("message");
    expect(provisional.messages).toEqual([
      {
        id: provisional.pending?.type === "message" ? provisional.pending.command : "",
        role: "user",
        parts: [{ type: "text", text: "Hello" }],
      },
    ]);

    // 2. Lose POST ack, then refresh (GET): admitted turn suppresses overlay, uncertainty retained
    releasePost.resolve();
    await submitPromise;
    expect(client.getSnapshot().pending?.type).toBe("message");
    await client.refresh();
    const afterRefresh = client.getSnapshot();
    expect(afterRefresh.pending?.type).toBe("message");
    expect(afterRefresh.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(afterRefresh.messages[0]).toMatchObject({
      role: "user",
      parts: [{ type: "text", text: "Hello" }],
    });

    // 3. Retry same command: still exactly one prompt, pending clears
    await client.retry();
    expect(client.getSnapshot().pending).toBeUndefined();
    expect(client.getSnapshot().messages.filter((m) => m.role === "user")).toHaveLength(1);

    // 4. Second distinct command with identical text produces two user prompts
    await client.submit("Hello");
    const userRows = client.getSnapshot().messages.filter((m) => m.role === "user");
    expect(userRows).toHaveLength(2);
    expect(userRows[0]!.id).not.toBe(userRows[1]!.id);
    expect(userRows.map((m) => m.parts[0]!.text)).toEqual(["Hello", "Hello"]);

    // 5. Answer command produces zero user messages
    await client.newThread();
    await client.submit("Play");
    const game = client.getSnapshot().messages[1]!.parts[0] as ToolPart;
    const offer = game.parts[0]!;
    if (offer.type !== "interaction") {
      throw new Error("Expected interaction");
    }
    await offer.question.respond({ position: 0 });
    expect(client.getSnapshot().messages.filter((m) => m.role === "user")).toHaveLength(1);
  });

  // Extra REQ-007 check: mid-stream recorded view covers only its sample and preserves an uncovered second sample's preview
  it(`${runtime.name}: TC-004b mid-stream recorded view replaces covered preview without erasing an uncovered preview`, async () => {
    const { handlers } = createChatHttpServer(runtime, {
      createRun(thread) {
        const frames = createBufferedSignal<unknown, void, Y>(runtime);
        return {
          events: (offset = 0) => frames.from(offset),
          *run() {
            // Sample 1 previews, then sample 2 previews, then view covering only sample 1 arrives
            frames.send({ type: "text-delta", messageId: "sample-1", delta: "First" });
            frames.send({ type: "text-delta", messageId: "sample-2", delta: "Second" });
            const partialView = {
              thread,
              latest: "turn-1",
              turns: [
                {
                  execution: "turn-1",
                  command: "cmd-1",
                  prompt: "Hi",
                  status: "running" as const,
                  messages: [
                    {
                      role: "assistant" as const,
                      id: "sample-1",
                      parts: [{ type: "text" as const, text: "First recorded" }],
                    },
                  ],
                },
              ],
            };
            frames.send({ type: "view", view: partialView });
            const finalView = {
              ...partialView,
              turns: [
                {
                  ...partialView.turns[0]!,
                  status: "completed" as const,
                  messages: [
                    ...partialView.turns[0]!.messages,
                    {
                      role: "assistant" as const,
                      id: "sample-2",
                      parts: [{ type: "text" as const, text: "Second recorded" }],
                    },
                  ],
                },
              ],
            };
            frames.send({ type: "finished", thread, runId: "r1", view: finalView });
            frames.close();
            return finalView;
          },
        };
      },
    });
    const client = createHttpChatClient(
      { endpoint: "/tc004b", tools: [] },
      { storage: memoryStorage().storage, fetch: handlerFetch(handlers) },
    );
    onTestFinished(() => client.disconnect());
    const history: (readonly ChatMessage[])[] = [];
    const unsub = client.subscribe(() => {
      history.push(client.getSnapshot().messages);
    });
    await client.connect();
    unsub();

    // At the intermediate snapshot where sample-1 is recorded and sample-2 is still a preview:
    const mid = history.find(
      (msgs) =>
        msgs.some(
          (m) =>
            m.id === "sample-1" &&
            m.role === "assistant" &&
            m.parts[0]?.type === "text" &&
            m.parts[0].text === "First recorded",
        ) &&
        msgs.some(
          (m) =>
            m.id === "sample-2" &&
            m.role === "assistant" &&
            m.parts[0]?.type === "text" &&
            m.parts[0].text === "Second",
        ),
    );
    expect(mid).toBeDefined();
    expect(mid!.filter((m) => m.id === "sample-1")).toHaveLength(1);
    expect(client.getSnapshot().messages).toEqual([
      { id: "cmd-1", role: "user", parts: [{ type: "text", text: "Hi" }] },
      { id: "sample-1", role: "assistant", parts: [{ type: "text", text: "First recorded" }] },
      { id: "sample-2", role: "assistant", parts: [{ type: "text", text: "Second recorded" }] },
    ]);
  });
});

// Verify createChatApp exports remain portable across runtimes without Node preset
forEachRuntime((runtime) => {
  it(`${runtime.name}: portable createChatApp exposes headless messages without React`, async () => {
    const app = createChatApp(runtime, {
      id: "fold/portable/1",
      tools: [],
      system: "Answer",
      *openStore() {
        const db = new DatabaseSync(":memory:");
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
          stream: () =>
            singleSampleStream(function* () {
              return {
                ok: true as const,
                value: {
                  model: { id: "s", api: "s", provider: "s" },
                  response: {
                    message: {
                      role: "assistant" as const,
                      content: [{ type: "text" as const, text: "Portable reply" }],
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
    const client = createHttpChatClient(
      { endpoint: "/portable", tools: [] },
      { storage: memoryStorage().storage, fetch: handlerFetch(app.handlers) },
    );
    onTestFinished(() => client.disconnect());
    await client.connect();
    await client.submit("Ping");
    expect(client.getSnapshot().messages).toMatchObject([
      { role: "user", parts: [{ type: "text", text: "Ping" }] },
      { role: "assistant", parts: [{ type: "text", text: "Portable reply" }] },
    ]);
  });
});
