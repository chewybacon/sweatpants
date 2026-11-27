import type { HttpChatEnvironment, HttpChatStorage } from "./contracts.ts";

/** Resolve browser services at call time. SSR and denied session storage use a
 * private in-memory store; no browser global is accessed during module loading. */
export function defaultHttpChatEnvironment(): HttpChatEnvironment {
  const values = new Map<string, string>();
  let storage: HttpChatStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
  try {
    if (typeof globalThis.sessionStorage !== "undefined") {
      storage = globalThis.sessionStorage;
    }
  } catch {
    /* Browser policy can deny access to session storage. */
  }
  const send = globalThis.fetch;
  return { storage, fetch: (...args) => send.call(globalThis, ...args) };
}
