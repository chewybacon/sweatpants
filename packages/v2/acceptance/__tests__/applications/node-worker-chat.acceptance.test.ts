import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createGuestPlacement } from "@sweatpan.ts/execution";
import { expect, it, onTestFinished } from "vitest";
import { createNodeWorkerPlacement } from "@sweatpan.ts/execution-worker/node";
import { createProviderChatSampling, type ChatCommand } from "@sweatpan.ts/chat";
import { iterateChatPartQuestions } from "@sweatpan.ts/chat/wire";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { plainChat } from "../../../../../apps/yo-chat-v2/src/server/plain-chat.ts";
import { playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { responsesServer } from "../../examples/openai-responses-server.ts";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

const endpoint = new URL(
  "../../../../../apps/yo-chat-v2/src/server/chat-worker.mjs",
  import.meta.url,
);

forEachRuntime((runtime) => {
  it(`${runtime.name}: worker rejects an unregistered program rather than running a fallback`, async () => {
    const placement = createNodeWorkerPlacement(runtime, endpoint);
    await expect(
      runtime.start(function* () {
        const guest = yield* placement.acquire({ program: "not-registered", input: null });
        return yield* guest.start();
      }).result,
    ).rejects.toThrow("Unknown worker program");
  });
  it(`${runtime.name}: a board move resumes the parked worker tree without sampling again`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "worker-ttt-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const server = await responsesServer({ tool: "play_ttt" });
    const placement = createGuestPlacement(
      runtime.composition,
      "node-worker.placement",
      createNodeWorkerPlacement(runtime, endpoint),
    );
    const acquired: string[] = [];
    const closed: string[] = [];
    const app = createAcceptanceChatApp(
      runtime,
      {
        ...plainChat,
        placement: placement.operations,
      },
      () => new DatabaseSync(join(dir, "game.sqlite")),
      async () => {
        const { model, provider } = await createPiAiCatalogProvider(
          runtime,
          "openai/gpt-4o-mini",
          server.baseUrl,
        );
        return createProviderChatSampling(model, provider);
      },
    );
    const run = (cmd: ChatCommand | null) =>
      runtime.start(function* () {
        yield* placement.around({
          *acquire([invocation], next) {
            const guest = yield* next(invocation);
            acquired.push(invocation.program);
            return {
              ...guest,
              *close() {
                yield* guest.close();
                closed.push(invocation.program);
              },
            };
          },
        });
        return yield* app.createRun("game", cmd).run();
      }).result;
    const initial = await run({
      type: "message",
      command: crypto.randomUUID(),
      after: null,
      prompt: "Play",
    });
    const question = [...iterateChatPartQuestions(initial.turns[0].messages[0].parts)][0];
    if (question.state !== "open") {
      throw new Error("Expected board");
    }
    expect(acquired).toContain(app.program.id);
    expect(acquired).toContain(playTtt.id);
    expect(closed.sort()).toEqual(acquired.sort());
    acquired.length = 0;
    closed.length = 0;
    expect(await run(null)).toEqual(initial);
    expect(acquired).toEqual([]);
    const next = await run({
      type: "answer",
      root: question.root,
      execution: question.execution,
      grant: question.grant,
      value: { position: 0 },
    });
    const questions = [...iterateChatPartQuestions(next.turns[0].messages[0].parts)];
    expect(questions.find((q) => q.state === "open")).toMatchObject({
      execution: question.execution,
      input: { seat: "O", board: ["X", null, null, null, null, null, null, null, null] },
    });
    expect(acquired).toContain(playTtt.id);
    expect(closed.sort()).toEqual(acquired.sort());
    expect(server.requests).toHaveLength(1);
  }, 30000);
});
