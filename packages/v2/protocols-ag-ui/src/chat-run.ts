import { CHAT_VIEW_EVENT, type ChatView } from "@sweatpan.ts/protocols";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ChatRunOptions } from "@sweatpan.ts/protocols";
import { createAgUiRun } from "./run.ts";

/** Safe public error used in place of private execution diagnostics. */
export const DEFAULT_CHAT_ERROR_MESSAGE =
  "The request did not finish. Check server configuration or retry the same command. Progress may already be saved.";

/** Project open questions as AG-UI interrupts. A parked turn finishes only this attempt. */
export function createChatAgUiRun<Y>(
  runtime: Runtime<Y>,
  { thread, command, execute }: ChatRunOptions<Y>,
  errorMessage = DEFAULT_CHAT_ERROR_MESSAGE,
) {
  return createAgUiRun<ChatView, ChatView, Y>(runtime, {
    threadId: thread,
    errorMessage,
    outcome(view) {
      const interrupts = view.turns.flatMap((turn) =>
        turn.parts.flatMap((part) =>
          part.type === "tool"
            ? part.questions
                .filter((question) => question.state === "open")
                .map((question) => ({
                  id: question.id,
                  reason: "input_required",
                  metadata: { "sweatpants/question": question },
                }))
            : [],
        ),
      );
      return interrupts.length ? { type: "interrupt", interrupts } : undefined;
    },
    *execute(publish) {
      const view = yield* execute(command, publish.text);
      publish.endText();
      publish.custom(CHAT_VIEW_EVENT, view);
      return view;
    },
  });
}
