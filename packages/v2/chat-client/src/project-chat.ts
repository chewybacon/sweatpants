import type { ChatMessageView, HttpChatState } from "./contracts.ts";

/** Project one session snapshot into ordered transcript rows. No I/O or React lifecycle. */
export function projectChat(state: HttpChatState) {
  const { view, pending } = state;
  const turns = view?.turns ?? [];
  const messages: ChatMessageView[] = [];
  let waiting = false;
  for (const turn of turns) {
    messages.push({ type: "prompt", id: turn.execution, text: turn.prompt });
    for (const part of turn.parts) {
      messages.push(part);
      if (part.type === "tool" && part.questions.some((q) => q.state === "open")) {
        waiting = true;
      }
    }
  }
  if (pending?.type === "message" && view?.latest === pending.after) {
    messages.push({ type: "prompt", id: pending.command, text: pending.prompt });
  }
  if (state.busy) {
    messages.push({ type: "progress", id: "progress", text: state.text });
  }
  const last = turns.at(-1);
  return {
    messages,
    waiting,
    running: last?.status === "running",
    canSend:
      !!view && state.loaded && !state.busy && !pending && (!last || last.status === "completed"),
  };
}
