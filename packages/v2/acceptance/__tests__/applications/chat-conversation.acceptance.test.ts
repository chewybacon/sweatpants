import type { Runtime } from "@sweatpan.ts/runtime";
import type { Operation } from "@standard-durability/core";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { createRecovery } from "@sweatpan.ts/durable";
import {
  createChatConversation,
  defineChatProgram,
  type ChatConversationStore,
} from "@sweatpan.ts/chat-host";
import {
  singleSampleStream,
  type ChatHistoryMessage,
  type ChatLoopResult,
} from "@sweatpan.ts/chat";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  it(`${runtime.name}: conversation retries repair reserved admission without resampling or crossing namespaces`, async () => {
    function run<T>(work: () => Operation<T, Y>) {
      return runtime.start(work).result;
    }
    const db = new DatabaseSync(":memory:");
    onTestFinished(() => {
      db.close();
      expect(() => db.prepare("SELECT 1")).toThrow();
    });
    const store = createSqliteConversationStore<Y>({
      connection: createNodeSqliteConnection(db),
      serializer: v8Serializer,
    });
    const program = defineChatProgram<ChatLoopResult>({
      id: "conversation/acceptance/1",
      history(value) {
        const input = value as { history: readonly ChatHistoryMessage[]; prompt: string };
        return [...input.history, { role: "user", content: input.prompt }];
      },
      toolResult: (value) => ({ content: JSON.stringify(value), isError: false }),
      result: (value) => value,
    });
    let samples = 0;
    let gap = false;
    let bindForbidden = false;
    const histories: (readonly ChatHistoryMessage[])[] = [];
    const interrupted: typeof store = {
      ...store,
      *reserveTurn(request) {
        const row = yield* store.reserveTurn(request);
        if (gap) {
          gap = false;
          throw new Error("admission gap");
        }
        return row;
      },
    };
    function conversation(key: string, selected: ChatConversationStore<Y> = interrupted) {
      return createChatConversation(runtime, {
        name: key,
        conversation: key,
        thread: "shared-thread",
        program,
        systemMessage: { role: "system", content: "Be concise" },
        tools: [],
        store: selected,
        bindTurn(journal) {
          if (bindForbidden) {
            throw new Error("Read must not bind execution");
          }
          return program.bind(runtime, {
            journal,
            tools: [],
            matches: isDeepStrictEqual,
            recovery: (options) => createRecovery(runtime.composition, options),
            sampling: {
              stream: (request) =>
                singleSampleStream(function* () {
                  samples++;
                  histories.push(request.history);
                  return {
                    ok: true as const,
                    value: {
                      model: { id: "fixture", provider: "fixture", api: "scripted" },
                      response: {
                        message: {
                          role: "assistant" as const,
                          content: [{ type: "text" as const, text: "Hello back" }],
                        },
                        stopReason: "stop",
                        usage: null,
                        source: null,
                        responseId: null,
                        errorMessage: null,
                      },
                    },
                  };
                }),
            },
          });
        },
      });
    }
    const a = conversation("app-a/shared-thread");
    const b = conversation("app-b/shared-thread");
    const first = { command: "one", prompt: "Hello", after: null };
    const one = await run(() => a.operations.submit(first));
    expect(one).toEqual({ execution: JSON.stringify(["app-a/shared-thread", "one"]), ordinal: 1 });
    expect(await run(() => a.operations.submit(first))).toEqual(one);
    expect(samples).toBe(1);
    for (const altered of [
      { ...first, prompt: "Tampered" },
      { ...first, after: one.execution },
    ]) {
      await expect(run(() => a.operations.submit(altered))).rejects.toThrow("Submission ID reused");
    }
    await expect(run(() => a.operations.submit({ ...first, command: "two" }))).rejects.toThrow(
      "Stale conversation predecessor",
    );
    const second = { command: "two", prompt: "Again", after: one.execution };
    gap = true;
    await expect(run(() => a.operations.submit(second))).rejects.toThrow("admission gap");
    expect(samples).toBe(1);
    expect(await run(() => store.listTurns("app-a/shared-thread"))).toHaveLength(2);
    await expect(
      run(() =>
        a.operations.submit({
          command: "premature",
          prompt: "Too soon",
          after: JSON.stringify(["app-a/shared-thread", "two"]),
        }),
      ),
    ).rejects.toThrow("Previous turn is not completed");
    expect(await run(() => store.listTurns("app-a/shared-thread"))).toHaveLength(2);
    const two = await run(() => a.operations.submit(second));
    expect(two.ordinal).toBe(2);
    expect(samples).toBe(2);
    expect(histories[1]).toContainEqual({ role: "user", content: "Hello" });
    expect(await run(() => a.operations.submit(second))).toEqual(two);
    expect(samples).toBe(2);
    bindForbidden = true;
    const view = await run(() => a.operations.read());
    expect(view.turns.map((turn) => turn.execution)).toEqual([one.execution, two.execution]);
    expect(view.turns[0]).toMatchObject({
      status: "completed",
      messages: [{ parts: [{ type: "text", text: "Hello back" }] }],
    });
    expect(await run(() => b.operations.read())).toEqual({
      thread: "shared-thread",
      latest: null,
      turns: [],
    });
    await expect(
      run(() => store.openTurnJournal("app-b/shared-thread", one.execution, program.id)),
    ).rejects.toThrow("outside this conversation");
    await expect(
      run(() => store.openTurnJournal("app-a/shared-thread", one.execution, "wrong")),
    ).rejects.toThrow("Unavailable conversation program");
  });
});
