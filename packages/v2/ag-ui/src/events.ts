import { EventType, type RunFinishedEvent } from "@ag-ui/core";
import { iterateChatPartQuestions, type ChatRunEvent, type ChatView } from "@sweatpan.ts/chat/wire";
import type { Stream } from "@sweatpan.ts/runtime";
import { CHAT_VIEW_EVENT, type AgUiChatEvent } from "./contracts.ts";

function openQuestionOutcome(view: ChatView): RunFinishedEvent["outcome"] {
  const interrupts = view.turns.flatMap((turn) =>
    turn.messages.flatMap((message) =>
      [...iterateChatPartQuestions(message.parts)]
        .filter((question) => question.state === "open")
        .map((question) => ({
          id: question.id,
          reason: "input_required",
          metadata: { "sweatpants/question": question },
        })),
    ),
  );
  return interrupts.length ? { type: "interrupt", interrupts } : undefined;
}

/** Create a per-run stateful encoder mapping ChatRunEvent values to standard AG-UI frames. */
function createAgUiChatEncoder(): (event: ChatRunEvent) => readonly AgUiChatEvent[] {
  let openTextId: string | undefined;
  function closeText(out: AgUiChatEvent[]) {
    if (openTextId !== undefined) {
      out.push({ type: EventType.TEXT_MESSAGE_END, messageId: openTextId });
      openTextId = undefined;
    }
  }
  return (event) => {
    const out: AgUiChatEvent[] = [];
    switch (event.type) {
      case "started":
        out.push({
          type: EventType.RUN_STARTED,
          threadId: event.thread,
          runId: event.runId,
        });
        break;
      case "text-delta":
        if (openTextId !== event.messageId) {
          closeText(out);
          openTextId = event.messageId;
          out.push({
            type: EventType.TEXT_MESSAGE_START,
            messageId: event.messageId,
            role: "assistant",
          });
        }
        if (event.delta) {
          out.push({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: event.messageId,
            delta: event.delta,
          });
        }
        break;
      case "view":
        closeText(out);
        out.push({
          type: EventType.CUSTOM,
          name: CHAT_VIEW_EVENT,
          value: event.view,
        });
        break;
      case "finished":
        closeText(out);
        out.push({
          type: EventType.CUSTOM,
          name: CHAT_VIEW_EVENT,
          value: event.view,
        });
        out.push({
          type: EventType.RUN_FINISHED,
          threadId: event.thread,
          runId: event.runId,
          outcome: openQuestionOutcome(event.view),
        });
        break;
      case "error":
        closeText(out);
        out.push({
          type: EventType.RUN_ERROR,
          message: event.message,
        });
        break;
    }
    return out;
  };
}

/** Observe native chat events as AG-UI events. Each subscription owns its text boundaries.
 * No execution handle, persistence, resume offset, or source lifecycle control. */
export function toAgUiEvents<Y>(
  events: Stream<ChatRunEvent, void, Y>,
): Stream<AgUiChatEvent, void, Y> {
  return {
    *[Symbol.iterator]() {
      const source = yield* events;
      const project = createAgUiChatEncoder();
      let pending: readonly AgUiChatEvent[] = [];
      let index = 0;
      return {
        *next() {
          while (index === pending.length) {
            const item = yield* source.next();
            if (item.done) {
              return item;
            }
            pending = project(item.value);
            index = 0;
          }
          return { done: false as const, value: pending[index++]! };
        },
      };
    },
  };
}
