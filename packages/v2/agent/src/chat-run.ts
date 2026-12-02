import type { ChatRunEvent } from "@sweatpan.ts/chat/wire";
import { createBufferedSignal, type Runtime } from "@sweatpan.ts/runtime";
import type { ChatRun, ChatRunOptions } from "./contracts.ts";

/** Safe public error used in place of private execution diagnostics. */
export const DEFAULT_CHAT_ERROR_MESSAGE =
  "The request did not finish. Check server configuration or retry the same command. Progress may already be saved.";

/** Construct a lazy, single-owner chat run with independent event readers.
 * Owns cancellation, joined cleanup before terminal events, public-safe error
 * fallback, and the ending ChatView snapshot on every successful run. */
export function createChatRun<Y>(runtime: Runtime<Y>, options: ChatRunOptions<Y>): ChatRun<Y> {
  const events = createBufferedSignal<ChatRunEvent, void, Y>(runtime);
  const errorMessage = options.errorMessage ?? DEFAULT_CHAT_ERROR_MESSAGE;
  let started = false;
  return {
    events: (offset = 0) => ({
      *[Symbol.iterator]() {
        const source = yield* events.from(offset);
        return {
          *next() {
            const item = yield* source.next();
            return item.done ? item : { done: false as const, value: structuredClone(item.value) };
          },
        };
      },
    }),
    *run(signal = new AbortController().signal) {
      if (started) {
        throw new Error("Chat run already started");
      }
      started = true;
      return yield* runtime.composition.scoped(function* () {
        let active = true;
        let began = false;
        let terminal = false;
        yield* runtime.composition.ensure(function* () {
          // Native scope/cleanup failures may bypass a generator catch. Publish
          // the public fallback only after those resources have unwound.
          if (began && !terminal) {
            terminal = true;
            events.send({ type: "error", message: errorMessage });
          }
          active = false;
          events.close();
        });
        return yield* runtime.withSignal(signal, function* () {
          const runId = options.runId ?? crypto.randomUUID();
          began = true;
          events.send({ type: "started", thread: options.thread, runId });
          try {
            // Publish terminal success only after command-owned cleanup has joined.
            const view = yield* runtime.composition.scoped(() =>
              options.execute(
                options.command,
                {
                  send({ messageId, delta }) {
                    if (active && delta) {
                      events.send({ type: "text-delta", messageId, delta });
                    }
                  },
                },
                (snapshot) => {
                  if (active) {
                    events.send({ type: "view", view: structuredClone(snapshot) });
                  }
                },
              ),
            );
            active = false;
            terminal = true;
            events.send({
              type: "finished",
              thread: options.thread,
              runId,
              view: structuredClone(view),
            });
            return view;
          } catch (error) {
            active = false;
            terminal = true;
            events.send({ type: "error", message: errorMessage });
            throw error;
          }
        });
      });
    },
  };
}
