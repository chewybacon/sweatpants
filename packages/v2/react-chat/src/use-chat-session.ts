import { useEffect, useState, useSyncExternalStore } from "react";
import {
  createHttpChatClient,
  defaultHttpChatEnvironment,
  type HttpChatClientConfig,
  type HttpChatEnvironment,
} from "@sweatpan.ts/chat-client";
import type { ChatSession } from "./contracts.ts";

/** Own one chat client for this component lifetime. Config and environment are
 * captured on first render; remount to replace them. StrictMode reconnects perform
 * reads only, never automatic command retries. Unmount aborts transport observation. */
export function useChatSession(
  config: HttpChatClientConfig,
  environment: HttpChatEnvironment = defaultHttpChatEnvironment(),
): ChatSession {
  const [client] = useState(() => createHttpChatClient(config, environment));
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  useEffect(() => {
    void client.connect();
    return () => {
      client.disconnect();
    };
  }, [client]);
  return {
    ...state,
    presentation: client.presentation,
    submit: client.submit,
    select: client.select,
    retry: client.retry,
    resume: client.resume,
    refresh: client.refresh,
  };
}
