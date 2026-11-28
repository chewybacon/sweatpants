import type { HttpChatClientConfig, HttpChatEnvironment } from "@sweatpan.ts/chat-client";
import type { ChatSession } from "./contracts.ts";
import { useChatSession } from "./use-chat-session.ts";

/** Own one chat session and expose its folded messages and actions for rendering.
 * Config is fixed until remount. */
export function useChat(
  config: HttpChatClientConfig,
  environment?: HttpChatEnvironment,
): ChatSession {
  return useChatSession(config, environment);
}
