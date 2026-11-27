import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import { createChatApp } from "@sweatpan.ts/agent";
import type { EffectionYield } from "@sweatpan.ts/runtime-effection";
import { createNodeChatApp } from "@sweatpan.ts/agent/node";
import { createHttpChatClient } from "@sweatpan.ts/chat-client";
import { createChatHttpHandlers } from "@sweatpan.ts/protocols-http";
import type { ChatRunOptions } from "@sweatpan.ts/protocols";
import { createBufferedSignal, type Runtime } from "@sweatpan.ts/runtime";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { responsesServer } from "../../examples/openai-responses-server.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

type Summary = { thread: string; turns: number };

// Deliberately not AG-UI: one public summary frame, with no lifecycle envelopes.
function createSummaryRun<Y>(runtime: Runtime<Y>, { command, execute }: ChatRunOptions<Y>) {
  const frames = createBufferedSignal<Summary, void, Y>(runtime);
  let started = false;
  return {
    protocol: "summary" as const,
    events: (offset = 0) => frames.from(offset),
    *run(signal = new AbortController().signal) {
      if (started) {
        throw new Error("Attempt already started");
      }
      started = true;
      try {
        const view = yield* runtime.withSignal(signal, () => execute(command, () => {}));
        frames.send({ thread: view.thread, turns: view.turns.length });
        return view;
      } finally {
        frames.close();
      }
    },
  };
}

const url = "http://localhost/chat/example";
const params = { thread: "example" };
forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  it(`${runtime.name}: custom SSE frames need a view and matching receipt before clearing a pending command`, async () => {
    let receipt: "missing" | "wrong" | "correct" = "missing";
    const commands: string[] = [];
    const handlers = createChatHttpHandlers(runtime, {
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
    const handlers = createChatHttpHandlers(runtime, {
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

  it(`${runtime.name}: configure a concrete run and stream its own event format`, async () => {
    let opened = 0;
    const app = createChatApp(runtime, {
      id: "summary/1",
      tools: [],
      system: "Answer questions",
      createRun: createSummaryRun,
      *openStore() {
        opened++;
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
        throw new Error("A read must not sample");
      },
    });
    const run = app.createRun(params.thread, null);
    expectTypeOf(run.protocol).toEqualTypeOf<"summary">();
    const summary = await runtime.start(function* () {
      const reader = yield* run.events();
      expect(opened).toBe(0);
      const view = yield* run.run();
      expect(view.turns).toEqual([]);
      return yield* reader.next();
    }).result;
    expect(summary).toEqual({ done: false, value: { thread: "example", turns: 0 } });
    await expect(runtime.start(() => run.run()).result).rejects.toThrow("already started");
    const response = await app.handlers.GET({ params, request: new Request(url) });
    expect(await response.text()).toBe('data: {"thread":"example","turns":0}\n\n');
  });
});

it("Node: a custom run serves a mutation that the default protocol can reopen", async () => {
  const server = await responsesServer({ text: ["Hello!"] });
  vi.stubEnv("OPENAI_BASE_URL", server.baseUrl);
  const dir = await mkdtemp(join(tmpdir(), "chat-run-adapter-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const config = {
    id: "swap/1",
    database: join(dir, "chat.sqlite"),
    system: "Say hello",
    tools: [],
    model: "openai/gpt-4o-mini",
  };
  function summary(
    this: typeof config,
    runtime: Runtime<EffectionYield>,
    options: ChatRunOptions<EffectionYield>,
  ) {
    expect(this).toBe(customConfig);
    return createSummaryRun(runtime, options);
  }
  const customConfig = { ...config, createRun: summary };
  const custom = createNodeChatApp(customConfig);
  const forward = (createRun?: typeof summary) => createNodeChatApp({ ...config, createRun });
  expectTypeOf(custom.createRun("example", null).protocol).toEqualTypeOf<"summary">();
  const response = await custom.handlers.POST({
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
  expect(await response.text()).toBe('data: {"thread":"example","turns":1}\n\n');
  const reopened = await forward().handlers.GET({
    params,
    request: new Request(url),
  });
  const events = await reopened.text();
  expect(events).toContain("RUN_FINISHED");
  expect(events).toContain("Hello!");
  expect(server.requests).toHaveLength(1);
});
