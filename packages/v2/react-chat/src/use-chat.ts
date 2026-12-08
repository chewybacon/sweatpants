import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  createHttpChatClient,
  defaultHttpChatEnvironment,
  type HttpChatEnvironment,
} from "@sweatpan.ts/chat-client";
import type { ToolInteractionContract } from "@sweatpan.ts/tools/internal";
import type { ChatSession, UseChatConfig } from "./contracts.ts";
import { TOOL_UI } from "./types.ts";

function contractsOf(config: UseChatConfig): readonly ToolInteractionContract[] {
  const contracts = new Map<string, ToolInteractionContract>();
  const seen = new Set<unknown>();
  for (const tool of config.tools ?? []) {
    if (seen.has(tool)) {
      continue;
    }
    if (contracts.has(tool.program)) {
      throw new Error(`Duplicate tool UI registration: ${tool.program}`);
    }
    seen.add(tool);
    contracts.set(tool.program, tool[TOOL_UI].contract);
  }
  return [...contracts.values()];
}

/** Own one chat session and expose its phase, folded messages and actions for rendering.
 * Interaction contracts are derived from `tools`. Config and environment overrides are captured
 * on first render; remount to replace them. Connects on mount and disconnects on unmount;
 * StrictMode reconnects only read state and never retry commands. */
export function useChat(
  config: UseChatConfig,
  environment?: Partial<HttpChatEnvironment>,
): ChatSession {
  const [client] = useState(() => {
    const defaults = defaultHttpChatEnvironment();
    return createHttpChatClient(
      { endpoint: config.endpoint, tools: contractsOf(config), decodeEvent: config.decodeEvent },
      {
        fetch: environment?.fetch ?? defaults.fetch,
        storage: environment?.storage ?? defaults.storage,
      },
    );
  });
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  useEffect(() => {
    void client.connect();
    return () => {
      client.disconnect();
    };
  }, [client]);
  return useMemo(
    () => ({
      phase: state.phase,
      messages: state.messages,
      error: state.error,
      send: client.send,
      refresh: client.refresh,
      threads: {
        current: state.current,
        list: state.threads,
        create: client.createThread,
        select: client.selectThread,
      },
    }),
    [client, state],
  );
}
