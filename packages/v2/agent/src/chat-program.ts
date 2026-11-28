import { z } from "zod";
import type { ChatHistoryMessage, ChatLoopResult } from "@sweatpan.ts/chat";
import { defineChatProgram } from "@sweatpan.ts/chat-host";

const turnInput = z.object({
  prompt: z.string(),
  history: z.custom<readonly ChatHistoryMessage[]>(Array.isArray),
});

/** Share the versioned root evaluator between the host and a placement entry. */
export function defineChatAppProgram(id: string) {
  return defineChatProgram<ChatLoopResult>({
    id,
    history(value) {
      const { history, prompt } = turnInput.parse(value);
      return [...history, { role: "user", content: prompt }];
    },
    toolResult(value) {
      return { content: typeof value === "string" ? value : JSON.stringify(value), isError: false };
    },
    result: (value) => value,
  });
}
