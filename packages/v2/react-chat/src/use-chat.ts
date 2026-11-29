import { useEffect, useState, useSyncExternalStore } from "react";
import {
  createHttpChatClient,
  defaultHttpChatEnvironment,
  type HttpChatClientConfig,
  type HttpChatEnvironment,
} from "@sweatpan.ts/chat-client";
import type { ChatSession, ToolUIPlugin, UseChatConfig } from "./contracts.ts";
import { PLUGIN_INTERNALS } from "./types.ts";

function resolveClientConfig(config: UseChatConfig | HttpChatClientConfig): HttpChatClientConfig {
  if ("plugins" in config && config.plugins) {
    const seen = new Set<string>();
    const derived = config.plugins.map((plugin) => {
      if (seen.has(plugin.program)) {
        throw new Error("Duplicate tool UI registration");
      }
      seen.add(plugin.program);
      return plugin[PLUGIN_INTERNALS].contract;
    });
    const merged = config.tools ? [...config.tools, ...derived] : derived;
    const unique = [...new Map(merged.map((tool) => [tool.id, tool])).values()];
    return { endpoint: config.endpoint, tools: unique, decodeEvent: config.decodeEvent };
  }
  return {
    endpoint: config.endpoint,
    tools: config.tools ?? [],
    decodeEvent: config.decodeEvent,
  };
}

/** Own one chat session and expose its folded messages and actions for rendering.
 * Pass `plugins` to derive tool contracts automatically, or explicit `tools`.
 * Config and environment overrides are captured on first render; remount to replace them.
 * StrictMode reconnects perform reads only, never automatic command retries. Unmount aborts observation. */
const EMPTY_PLUGINS: readonly ToolUIPlugin[] = Object.freeze([]);

export function useChat(
  config: UseChatConfig | HttpChatClientConfig,
  environment?: Partial<HttpChatEnvironment>,
): ChatSession {
  const [{ client, plugins }] = useState(() => {
    const defaults = defaultHttpChatEnvironment();
    const resolved: HttpChatEnvironment = {
      fetch: environment?.fetch ?? defaults.fetch,
      storage: environment?.storage ?? defaults.storage,
    };
    const capturedPlugins =
      "plugins" in config && config.plugins ? Object.freeze([...config.plugins]) : EMPTY_PLUGINS;
    return {
      client: createHttpChatClient(resolveClientConfig(config), resolved),
      plugins: capturedPlugins,
    };
  });
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  useEffect(() => {
    void client.connect();
    return () => {
      client.disconnect();
    };
  }, [client]);
  return {
    ...state,
    plugins,
    presentation: client.presentation,
    submit: client.submit,
    newThread: client.newThread,
    switchThread: client.switchThread,
    retry: client.retry,
    resume: client.resume,
    refresh: client.refresh,
  };
}
