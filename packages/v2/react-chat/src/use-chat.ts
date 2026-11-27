import {
  projectChat,
  type HttpChatClientConfig,
  type HttpChatEnvironment,
} from "@sweatpan.ts/chat-client";
import { useChatSession } from "./use-chat-session.ts";

/** Own one session and project its transcript for rendering. Config is fixed until remount. */
export function useChat(config: HttpChatClientConfig, environment?: HttpChatEnvironment) {
  const session = useChatSession(config, environment);
  return { ...session, ...projectChat(session) };
}
