import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNodeChatApp } from "@sweatpan.ts/agent/node";
import { createProviderChatSampling, drainSample } from "@sweatpan.ts/chat";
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
    const deltas: string[] = [];
    const sampling = createProviderChatSampling(model, provider);
    const result = await runtime.start(() =>
      drainSample(
        sampling.stream({
          round: 0,
          history: [{ role: "user", content: "Explain hooks" }],
          tools: [],
        }),
        (delta) => deltas.push(delta),
      ),
    ).result;
    expect(result.ok).toBe(true);
    expect(deltas).toEqual(["React ", "hooks"]);
    expect(server.requests).toMatchObject([{ model: "gpt-4o-mini", max_output_tokens: 2048 }]);
  });
});

it("Node chat preset: a confirmed turn reopens without provider configuration or another sample", async () => {
  const server = await responsesServer({ text: ["React hooks"] });
  vi.stubEnv("OPENAI_BASE_URL", server.baseUrl);
  const dir = await mkdtemp(join(tmpdir(), "node-chat-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const config = {
    id: "chat/1",
    system: "Answer in Markdown",
    model: "openai/gpt-4o-mini",
    database: join(dir, "nested", "chat.sqlite"),
    tools: [],
  };
  const params = { thread: "a" };
  const url = "http://localhost/chat/a";
  const response = await createNodeChatApp(config).handlers.POST({
    params,
    request: new Request(url, {
      method: "POST",
      body: JSON.stringify({
        type: "message",
        command: crypto.randomUUID(),
        prompt: "Explain hooks",
        after: null,
      }),
    }),
  });
  expect(await response.text()).toContain("RUN_FINISHED");
  const reopened = createNodeChatApp({ ...config, model: "invalid/unknown" });
  const view = await reopened.handlers.GET({ params, request: new Request(url) });
  expect(await view.text()).toContain("React hooks");
  expect(server.requests).toHaveLength(1);
});
