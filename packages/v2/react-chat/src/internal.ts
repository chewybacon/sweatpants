// Low-level participant bindings for custom (non-HTTP-chat) conversation clients and
// runtime-hosted elicitation. Threaded HTTP chat uses the root `useChat` / `defineToolUI` / `ToolView` surface.
export { createChatContext } from "./chat-context.ts";
export type { ChatProviderProps, ChatState } from "./contracts.ts";
export { createReactElicitHost } from "./react-elicit.ts";
export { ElicitViews } from "./elicit-views.ts";
export type {
  ReactElicitCapabilities,
  ElicitRender,
  ElicitRenderSource,
  ElicitViewsProps,
} from "./contracts.ts";
