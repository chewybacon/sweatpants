import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createHttpChatClient, type ChatMessage } from "@sweatpan.ts/chat-client";
import { configureFramework, createNodeChatApp } from "@sweatpan.ts/agent/node";
import { createProviderChatSampling } from "@sweatpan.ts/chat";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { forEachRuntime } from "../runtime/assembly.ts";

import { responsesServer } from "../../examples/openai-responses-server.ts";

forEachRuntime((runtime) => {
  it(`${runtime.name}: resolve the catalog and stream cumulative snapshots through the real SDK`, async () => {
    const server = await responsesServer({ text: ["React ", "hooks"] });
    for (const invalid of ["invalid", "openai/unknown-fixture-model"]) {
      await expect(createPiAiCatalogProvider(runtime, invalid, server.baseUrl)).rejects.toThrow();
    }
    const { model, provider } = await createPiAiCatalogProvider(
      runtime,
      "openai/gpt-4o-mini",
      server.baseUrl,
    );
    const snapshots: string[] = [];
    const sampling = createProviderChatSampling(model, provider);
    const result = await runtime.start(function* () {
      const sub = yield* sampling.stream({
        round: 0,
        history: [{ role: "user", content: "Explain hooks" }],
        tools: [],
      });
      while (true) {
        const item = yield* sub.next();
        if (item.done) {
          return item.value;
        }
        snapshots.push(item.value);
      }
    }).result;
    expect(result.ok).toBe(true);
    expect(snapshots).toEqual(["React ", "hooks"]);
    expect(server.requests).toMatchObject([{ model: "gpt-4o-mini", max_output_tokens: 2048 }]);
  });
});

it("Node chat preset: a confirmed turn reopens without provider configuration or another sample", async () => {
  const server = await responsesServer({ text: ["React ", "hooks"], omitResponseId: true });
  vi.stubEnv("OPENAI_BASE_URL", server.baseUrl);
  const dir = await mkdtemp(join(tmpdir(), "node-chat-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const framework = configureFramework({ database: join(dir, "nested", "chat.sqlite") });
  const config = {
    id: "chat/1",
    system: "Answer in Markdown",
    model: "openai/gpt-4o-mini",
    tools: [],
  };
  const storage = new Map<string, string>();
  let app = createNodeChatApp(framework, config);
  function connectClient() {
    return createHttpChatClient(
      { endpoint: "/chat", tools: [] },
      {
        storage: {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => {
            storage.set(key, value);
          },
        },
        async fetch(input, init) {
          const request = new Request(new URL(String(input), "http://localhost"), init);
          const params = { thread: new URL(request.url).pathname.split("/").at(-1)! };
          return request.method === "GET"
            ? app.handlers.GET({ request, params })
            : app.handlers.POST({ request, params });
        },
      },
    );
  }
  const client = connectClient();
  const live: ChatMessage[] = [];
  const unsubscribe = client.subscribe(() => {
    const state = client.getSnapshot();
    const last = state.messages.at(-1);
    if (state.busy && last?.role === "assistant") {
      live.push(last);
    }
  });
  await client.connect();
  await client.submit("Explain hooks");
  const message = {
    role: "assistant",
    id: live[0]!.id,
    parts: [{ type: "text", text: "React hooks" }],
  };
  expect(live[0]).toEqual({ ...message, parts: [{ type: "text", text: "React " }] });
  expect(client.getSnapshot().messages.at(-1)).toEqual(message);
  unsubscribe();
  client.disconnect();
  app = createNodeChatApp(framework, { ...config, model: "invalid/unknown" });
  const reopened = connectClient();
  await reopened.connect();
  expect(reopened.getSnapshot().messages.at(-1)).toEqual(message);
  reopened.disconnect();
  expect(server.requests).toHaveLength(1);
});
