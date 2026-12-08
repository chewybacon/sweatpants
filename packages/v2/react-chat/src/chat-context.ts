import { createContext, createElement, useContext, useMemo, useSyncExternalStore } from "react";
import type { ChatClient } from "@sweatpan.ts/chat-client/view";
import type { ChatProviderProps, ChatState } from "./contracts.ts";

/** Declare once outside components. Each declaration isolates a typed conversation
 * context; each provider selects a caller-owned client without creating any work. */
export function createChatContext<V, Command, Receipt>() {
  const Context = createContext<ChatClient<V, Command, Receipt> | undefined>(undefined);
  function ChatProvider({ client, children }: ChatProviderProps<V, Command, Receipt>) {
    return createElement(Context.Provider, { value: client }, children);
  }
  function useChat(): ChatState<V, Command, Receipt> {
    const client = useContext(Context);
    if (!client) {
      throw new Error("useChat must be used within its ChatProvider");
    }
    const store = useMemo(
      () => ({ subscribe: client.subscribe.bind(client), read: client.getSnapshot.bind(client) }),
      [client],
    );
    const snapshot = useSyncExternalStore(store.subscribe, store.read, store.read);
    const actions = useMemo(
      () => ({ respond: client.respond.bind(client), refresh: client.refresh.bind(client) }),
      [client],
    );
    return useMemo(() => ({ ...snapshot, ...actions }), [snapshot, actions]);
  }
  return { ChatProvider, useChat };
}
