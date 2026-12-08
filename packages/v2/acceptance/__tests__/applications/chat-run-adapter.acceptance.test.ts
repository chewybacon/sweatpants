import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import { toAgUiEvents, type AgUiChatEvent } from "@sweatpan.ts/protocol-ag-ui";
import { createChatApp } from "@sweatpan.ts/agent";
import { createChatHttpServer, createChatRun } from "@sweatpan.ts/agent/internal";
import { configureFramework, createNodeChatApp } from "@sweatpan.ts/agent/node";
import type { ChatRunEvent } from "@sweatpan.ts/chat";
import { createHttpChatClient } from "@sweatpan.ts/chat-client";
import { createMemoryRetainedStream } from "@sweatpan.ts/durable-streams";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams/client";
import { createBufferedSignal, type Runtime } from "@sweatpan.ts/runtime";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { responsesServer } from "../../examples/openai-responses-server.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

const url = "http://localhost/chat/example";
const params = { thread: "example" };

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  it(`${runtime.name}: live text appends in arrival order, including repeated chunks`, async () => {
    const { handlers } = createChatHttpServer(runtime, {
      createRun(thread, command) {
        return createChatRun(runtime, {
          thread,
          command,
          *execute(_command, textDeltas) {
            textDeltas.send({ messageId: "r", delta: "same" });
            textDeltas.send({ messageId: "r", delta: "same" });
            textDeltas.send({ messageId: "r", delta: "!" });
            return { thread, latest: null, turns: [] };
          },
        });
      },
    });
    const client = createHttpChatClient(
      { endpoint: "/chat", tools: [] },
      {
        storage: { getItem: () => null, setItem: () => {} },
        fetch(input) {
          const request = new Request(new URL(String(input), url));
          return handlers.GET({
            request,
            params: { thread: new URL(request.url).pathname.split("/").at(-1)! },
          });
        },
      },
    );
    const frames: unknown[] = [];
    const unsubscribe = client.subscribe(() => {
      const messages = client.getSnapshot().messages;
      if (messages.length) {
        frames.push(messages);
      }
    });
    await client.connect();
    unsubscribe();
    client.disconnect();
    expect(frames.at(-1)).toEqual([
      {
        role: "assistant",
        id: "r",
        parts: [{ type: "text", text: "samesame!" }],
      },
    ]);
  });

  it(`${runtime.name}: custom SSE frames need a view and matching receipt before clearing a pending command`, async () => {
    let receipt: "missing" | "wrong" | "correct" = "missing";
    const commands: string[] = [];
    const { handlers, close } = createChatHttpServer(runtime, {
      createRun(thread, command) {
        const frames = createBufferedSignal<unknown, void, Y>(runtime);
        return {
          events: (offset = 0) => frames.from(offset),
          *run() {
            const view = { thread, latest: null, turns: [] };
            frames.send({ snapshot: view });
            if (!command || receipt !== "missing") {
              frames.send({ receipt: command && receipt === "wrong" ? "other" : thread });
            }
            frames.close();
            return view;
          },
        };
      },
    });
    onTestFinished(close);
    const storage = new Map<string, string>();
    const client = createHttpChatClient(
      {
        endpoint: "/custom",
        tools: [],
        decodeEvent(frame) {
          if (frame && typeof frame === "object") {
            if ("snapshot" in frame) {
              return [{ type: "view", value: frame.snapshot }];
            }
            if ("receipt" in frame && typeof frame.receipt === "string") {
              return [{ type: "confirmed", thread: frame.receipt }];
            }
          }
          throw new Error("Unexpected custom frame");
        },
      },
      {
        storage: {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => {
            storage.set(key, value);
          },
        },
        async fetch(input, init) {
          const request = new Request(new URL(String(input), url), init);
          const params = { thread: new URL(request.url).pathname.split("/").at(-1)! };
          if (request.method === "GET") {
            return handlers.GET({ params, request });
          }
          commands.push(await request.clone().text());
          return handlers.POST({ params, request });
        },
      },
    );
    onTestFinished(() => client.disconnect());
    await client.connect();
    await client.submit("Hello");
    const pending = client.getSnapshot().pending;
    expect(pending?.type).toBe("message");
    receipt = "wrong";
    await client.retry();
    expect(client.getSnapshot().pending).toEqual(pending);
    expect(client.getSnapshot().error).toMatch(/wrong conversation/i);
    receipt = "correct";
    await client.retry();
    expect(client.getSnapshot().pending).toBeUndefined();
    expect(commands).toEqual([commands[0], commands[0], commands[0]]);
  });

  it(`${runtime.name}: a custom event without a JSON representation errors the SSE body`, async () => {
    const { handlers } = createChatHttpServer(runtime, {
      createRun(thread) {
        const frames = createBufferedSignal<undefined, void, Y>(runtime);
        return {
          events: (offset = 0) => frames.from(offset),
          *run() {
            frames.send(undefined);
            frames.close();
            return { thread, latest: null, turns: [] };
          },
        };
      },
    });
    const response = await handlers.GET({ params, request: new Request(url) });
    await expect(response.text()).rejects.toThrow(/no JSON representation/);
  });

  it(`${runtime.name}: resume offsets refer to delivered AG-UI frames, not native event positions`, async () => {
    const raw = createChatRun(runtime, {
      thread: "t",
      runId: "r",
      command: null,
      *execute(_command, textDeltas) {
        textDeltas.send({ messageId: "m1", delta: "Hello" });
        textDeltas.send({ messageId: "m1", delta: " world" });
        return { thread: "t", latest: null, turns: [] };
      },
    });
    const delivery = createMemoryRetainedStream();
    const full = await runtime.start(function* () {
      const native = yield* raw.events();
      const adapted = yield* toAgUiEvents(raw.events());
      yield* raw.run();
      expect((yield* native.next()).value).toMatchObject({ type: "started" });
      const frames: AgUiChatEvent[] = [];
      while (true) {
        const frame = yield* adapted.next();
        if (frame.done) {
          return frames;
        }
        frames.push(frame.value);
      }
    }).result;
    const offsets = delivery.writer.append(full);
    delivery.writer.close();
    // RUN_STARTED, TEXT_MESSAGE_START, CONTENT("Hello"), CONTENT(" world"), TEXT_MESSAGE_END, CUSTOM, RUN_FINISHED
    expect(full.map((e) => e.type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "CUSTOM",
      "RUN_FINISHED",
    ]);
    for (const [i, offset] of offsets.entries()) {
      expect(delivery.reader.snapshot(offset).items).toEqual(
        JSON.parse(JSON.stringify(full.slice(i + 1))),
      );
    }
  });

  it(`${runtime.name}: client caches recorded messages across tokens, hides stale prompts on conflict, and clears canSend on disconnect`, async () => {
    const makeRecordedView = (thread: string) => ({
      thread,
      latest: "turn-1",
      turns: [
        {
          execution: "turn-1",
          command: "cmd-1",
          prompt: "First",
          status: "completed" as const,
          messages: [
            {
              role: "assistant" as const,
              id: "m-1",
              parts: [{ type: "text" as const, text: "Recorded reply" }],
            },
          ],
        },
      ],
    });
    let mode: "initial" | "stream" | "conflict" = "initial";
    const { handlers, close } = createChatHttpServer(runtime, {
      createRun(thread, command) {
        return createChatRun(runtime, {
          thread,
          command,
          *execute(_cmd, textDeltas) {
            const recordedView = makeRecordedView(thread);
            if (mode === "stream") {
              textDeltas.send({ messageId: "m-2", delta: "Part 1" });
              textDeltas.send({ messageId: "m-2", delta: " Part 2" });
              return recordedView;
            }
            if (mode === "conflict") {
              return {
                thread,
                latest: "turn-other",
                turns: [
                  ...recordedView.turns,
                  {
                    execution: "turn-other",
                    command: "cmd-other",
                    prompt: "Other tab prompt",
                    status: "completed",
                    messages: [],
                  },
                ],
              };
            }
            return recordedView;
          },
        });
      },
    });
    onTestFinished(close);
    const storage = new Map<string, string>();
    let failPost = false;
    const client = createHttpChatClient(
      { endpoint: "/chat", tools: [] },
      {
        storage: {
          getItem: (k) => storage.get(k) ?? null,
          setItem: (k, v) => {
            storage.set(k, v);
          },
        },
        async fetch(input, init) {
          if (failPost && init?.method === "POST") {
            throw new Error("Network drop");
          }
          const request = new Request(new URL(String(input), url), init);
          const routeParams = { thread: new URL(request.url).pathname.split("/").at(-1)! };
          return request.method === "GET"
            ? handlers.GET({ request, params: routeParams })
            : handlers.POST({ request, params: routeParams });
        },
      },
    );
    onTestFinished(() => client.disconnect());
    await client.connect();
    expect(client.getSnapshot().canSend).toBe(true);

    // Stream two deltas and verify recorded message references remain stable across deltas
    mode = "stream";
    const recordedRefsDuringTokens: unknown[] = [];
    const unsub = client.subscribe(() => {
      const snap = client.getSnapshot();
      if (snap.busy && snap.messages.length >= 3) {
        recordedRefsDuringTokens.push(snap.messages[1]);
      }
    });
    await client.refresh();
    unsub();
    expect(recordedRefsDuringTokens.length).toBeGreaterThanOrEqual(2);
    expect(recordedRefsDuringTokens[0]).toBe(recordedRefsDuringTokens[1]);

    // Submit fails delivery -> pending prompt shown; competing tab wins -> stale prompt hidden from transcript
    failPost = true;
    await client.submit("My local prompt");
    expect(client.getSnapshot().pending?.type).toBe("message");
    expect(
      client
        .getSnapshot()
        .messages.some((m) => m.role === "user" && m.parts[0]?.text === "My local prompt"),
    ).toBe(true);
    failPost = false;
    mode = "conflict";
    await client.refresh();
    expect(client.getSnapshot().pending?.type).toBe("message");
    expect(
      client
        .getSnapshot()
        .messages.some((m) => m.role === "user" && m.parts[0]?.text === "My local prompt"),
    ).toBe(false);
    expect(
      client
        .getSnapshot()
        .messages.some((m) => m.role === "user" && m.parts[0]?.text === "Other tab prompt"),
    ).toBe(true);

    // Disconnect clears canSend immediately
    client.disconnect();
    expect(client.getSnapshot().canSend).toBe(false);
  });

  it(`${runtime.name}: observing AG-UI output leaves the app and its browser client native`, async () => {
    const app = createChatApp(runtime, {
      id: "ag-ui-opt-in/1",
      tools: [],
      system: "Answer questions",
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
        throw new Error("Read only");
      },
    });
    const run = app.createRun("example", null);
    const first = await runtime.start(function* () {
      const reader = yield* toAgUiEvents(run.events());
      yield* run.run();
      return yield* reader.next();
    }).result;
    if (!first.done) {
      expectTypeOf(first.value).toEqualTypeOf<AgUiChatEvent>();
      expect(first.value.type).toBe("RUN_STARTED");
    }
    const client = createHttpChatClient(
      { endpoint: "/chat", tools: [] },
      {
        storage: { getItem: () => null, setItem: () => {} },
        fetch(input) {
          const request = new Request(new URL(String(input), url));
          return app.handlers.GET({
            request,
            params: { thread: new URL(request.url).pathname.split("/").at(-1)! },
          });
        },
      },
    );
    await client.connect();
    expect(client.getSnapshot().phase.kind).not.toBe("loading");
    expect(client.getSnapshot().error).toBeUndefined();
    client.disconnect();
  });
});

it("Node: a native mutation reopens without sampling again", async () => {
  const server = await responsesServer({ text: ["Hello!"] });
  vi.stubEnv("OPENAI_BASE_URL", server.baseUrl);
  const dir = await mkdtemp(join(tmpdir(), "chat-run-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const framework = configureFramework({ database: join(dir, "chat.sqlite") });
  const config = {
    id: "swap/1",
    system: "Say hello",
    tools: [],
    model: "openai/gpt-4o-mini",
  };
  const app = createNodeChatApp(framework, config);
  const response = await app.handlers.POST({
    params,
    request: new Request(url, {
      method: "POST",
      body: JSON.stringify({
        type: "message",
        after: null,
        command: crypto.randomUUID(),
        prompt: "Hello",
      }),
    }),
  });
  const customItems: unknown[] = [];
  await readDurableStreamResponse(response, (item) => {
    customItems.push(item);
  });
  expect(customItems.at(-1)).toMatchObject({ type: "finished", thread: "example" });

  const reopened = await createNodeChatApp(framework, config).handlers.GET({
    params,
    request: new Request(url),
  });
  const nativeItems: ChatRunEvent[] = [];
  await readDurableStreamResponse(reopened, (item) => {
    nativeItems.push(item as ChatRunEvent);
  });
  expect(nativeItems.at(-1)).toMatchObject({
    type: "finished",
    thread: "example",
    view: {
      turns: [{ messages: [{ parts: [{ type: "text", text: "Hello!" }] }] }],
    },
  });
  expect(server.requests).toHaveLength(1);
});

it("readDurableStreamResponse handles chunk splits, CRLF, unknown events, and pre-aborted stalled bodies", async () => {
  const encoder = new TextEncoder();
  const payload =
    "event: ping\r\ndata: not-json-heartbeat\r\n\r\n" +
    'event: data\r\ndata: [{"a":1},\r\ndata: {"a":2}]\r\n\r\n' +
    'event: control\r\ndata: {"streamNextOffset":"0000000000000002","streamClosed":true}\r\n\r\n';
  const sseStream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Split into tiny chunks crossing CRLF and JSON boundaries
      for (let i = 0; i < payload.length; i += 7) {
        controller.enqueue(encoder.encode(payload.slice(i, i + 7)));
      }
      controller.close();
    },
  });
  const items: unknown[] = [];
  const meta = await readDurableStreamResponse(
    new Response(sseStream, { headers: { "Content-Type": "text/event-stream" } }),
    (item) => {
      items.push(item);
    },
  );
  expect(items).toEqual([{ a: 1 }, { a: 2 }]);
  expect(meta).toEqual({ nextOffset: "0000000000000002", closed: true });

  // Pre-aborted signal returns immediately on stalled SSE and JSON responses without hanging
  const stalledSse = new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    headers: { "Content-Type": "text/event-stream" },
  });
  const stalledJson = new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    headers: { "Content-Type": "application/json" },
  });
  const aborted = AbortSignal.abort(new Error("already aborted"));
  await expect(readDurableStreamResponse(stalledSse, () => {}, aborted)).resolves.toEqual({
    nextOffset: undefined,
    closed: false,
  });
  await expect(readDurableStreamResponse(stalledJson, () => {}, aborted)).resolves.toEqual({
    nextOffset: undefined,
    closed: false,
  });
});
