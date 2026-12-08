import { EventType, type AGUIEvent } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { expect, it, onTestFinished } from "vitest";
import { toAgUiEvents, CHAT_VIEW_EVENT, type AgUiChatEvent } from "@sweatpan.ts/protocol-ag-ui";
import type { ChatSampleDeltaSink, ChatView } from "@sweatpan.ts/chat";
import { createChatRun } from "@sweatpan.ts/agent/internal";
import { createLatch } from "@sweatpan.ts/testing";
import { forEachRuntime } from "../runtime/assembly.ts";

function openQuestionView(thread: string): ChatView {
  return {
    thread,
    latest: "exec-1",
    turns: [
      {
        execution: "exec-1",
        prompt: "Pick two",
        command: "cmd-1",
        status: "running",
        messages: [
          {
            role: "assistant",
            id: "msg-1",
            parts: [
              {
                type: "tool",
                name: "pick",
                invocation: { kind: "model", callId: "call-1" },
                state: "running",
                parts: [
                  {
                    type: "interaction",
                    question: {
                      id: "question-1",
                      execution: "child-1",
                      root: "exec-1",
                      program: "pick/1",
                      effect: "choose",
                      input: { state: "waiting" },
                      state: "open",
                      grant: { requestId: "req-1", resolutionId: "res-1" },
                    },
                  },
                  {
                    type: "interaction",
                    question: {
                      id: "question-2",
                      execution: "child-2",
                      root: "exec-1",
                      program: "pick/1",
                      effect: "choose",
                      input: { state: "waiting" },
                      state: "open",
                      grant: { requestId: "req-2", resolutionId: "res-2" },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

forEachRuntime((runtime) => {
  for (const ending of ["parked", "plain", "failed", "cleanup-failed", "cancelled"] as const) {
    it(`${runtime.name}: chat run with AG-UI stream adapter handles ${ending}, joined cleanup and public data isolation`, async () => {
      const entered = createLatch<void>();
      const proceed = createLatch<void>();
      const cleaning = createLatch<void>();
      const release = createLatch<void>();
      let sink: ChatSampleDeltaSink | undefined;
      let emitIntermediate: ((view: ChatView) => void) | undefined;
      let closed = false;
      const intermediateView: ChatView = { thread: "thread", latest: "interim", turns: [] };
      const finalView =
        ending === "parked"
          ? openQuestionView("thread")
          : { thread: "thread", latest: "done", turns: [] };
      const run = createChatRun(runtime, {
        thread: "thread",
        runId: "attempt",
        command: null,
        errorMessage: "Public failure",
        *execute(_command, textDeltas, emitView) {
          sink = textDeltas;
          emitIntermediate = emitView;
          yield* runtime.composition.ensure(function* () {
            cleaning.resolve();
            yield* runtime.fromPromise(() => release.promise);
            closed = true;
            if (ending === "cleanup-failed") {
              throw new Error("Private provider cleanup failure");
            }
          });
          textDeltas.send({ messageId: "old", delta: "Old" });
          textDeltas.send({ messageId: "new", delta: "Replacement" });
          textDeltas.send({ messageId: "new", delta: " text" });
          emitView?.(intermediateView);
          (intermediateView as { latest: string | null }).latest = "private mutation";
          entered.resolve();
          yield* runtime.fromPromise(() => proceed.promise);
          if (ending === "failed") {
            throw new Error("Private provider credential details");
          }
          return finalView;
        },
      });
      expect(sink).toBeUndefined();
      const owner = runtime.start(() => run.run());
      void owner.result.catch(() => undefined);
      onTestFinished(async () => {
        proceed.resolve();
        release.resolve();
        await owner.cancel();
      });
      await entered.promise;
      let joined = false;
      const stopping =
        ending === "cancelled"
          ? owner.cancel().then(() => {
              joined = true;
            })
          : undefined;
      if (ending !== "cancelled") {
        proceed.resolve();
      }
      await cleaning.promise;
      expect(closed).toBe(false);
      expect(joined).toBe(false);
      release.resolve();
      if (stopping) {
        await stopping;
        expect(joined).toBe(true);
      } else if (ending === "failed" || ending === "cleanup-failed") {
        await expect(owner.result).rejects.toThrow("Private provider");
      } else {
        await expect(owner.result).resolves.toEqual(finalView);
      }
      expect(closed).toBe(true);
      sink!.send({ messageId: "old", delta: "late callback" });
      emitIntermediate?.({ thread: "thread", latest: "ignored", turns: [] });
      async function read() {
        return await runtime.start(function* () {
          const stream = yield* toAgUiEvents(run.events());
          const result: AgUiChatEvent[] = [];
          while (true) {
            const item = yield* stream.next();
            if (item.done) {
              return result;
            }
            result.push(item.value);
          }
        }).result;
      }
      const events = await read();
      const protocolEvents: AGUIEvent[] = events;
      for (const event of protocolEvents) {
        expect(EventSchemas.safeParse(event).success).toBe(true);
      }
      expect(events[0]).toEqual({ type: "RUN_STARTED", threadId: "thread", runId: "attempt" });
      expect(
        events.filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT).map((e) => e.delta),
      ).toEqual(["Old", "Replacement", " text"]);
      const starts = events.filter((e) => e.type === EventType.TEXT_MESSAGE_START);
      expect(starts).toHaveLength(2);
      expect(starts[0]!.messageId).not.toBe(starts[1]!.messageId);
      expect(events.filter((e) => e.type === EventType.TEXT_MESSAGE_END)).toHaveLength(2);
      expect(JSON.stringify(events)).not.toMatch(
        /Private provider|private mutation|late callback|ignored/,
      );
      const customs = events.filter((e) => e.type === EventType.CUSTOM);
      expect(customs[0]).toEqual({
        type: EventType.CUSTOM,
        name: CHAT_VIEW_EVENT,
        value: { thread: "thread", latest: "interim", turns: [] },
      });
      if (customs[0]) {
        (customs[0].value as { latest: string | null }).latest = "reader mutation";
      }
      expect((await read()).find((e) => e.type === EventType.CUSTOM)?.value.latest).toBe("interim");
      if (ending === "parked" || ending === "plain") {
        const terminal = events.at(-1);
        expect(terminal).toMatchObject({
          type: "RUN_FINISHED",
          threadId: "thread",
          runId: "attempt",
        });
        if (ending === "parked") {
          expect(terminal).toMatchObject({
            outcome: {
              type: "interrupt",
              interrupts: [
                { id: "question-1", reason: "input_required" },
                { id: "question-2", reason: "input_required" },
              ],
            },
          });
        } else {
          expect(terminal).toEqual({
            type: "RUN_FINISHED",
            threadId: "thread",
            runId: "attempt",
            outcome: undefined,
          });
        }
      } else {
        expect(events.some((e) => e.type === EventType.RUN_FINISHED)).toBe(false);
        expect(events.at(-1)).toEqual({ type: "RUN_ERROR", message: "Public failure" });
      }
      await expect(runtime.start(() => run.run()).result).rejects.toThrow("already started");
    });
  }
});
