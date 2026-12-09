import type { ChatSampling } from "@sweatpan.ts/chat";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { TextSampling } from "./chat-prototype/sampling.ts";

/** Completed-only protocol peer for journeys that do not produce progress. */
export function completedSampling<Y>(
  _runtime: Runtime<Y>,
  sampling: ChatSampling<Y>,
): TextSampling<Y> {
  return sampling;
}
