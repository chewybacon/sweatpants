import type {
  CustomEvent,
  RunErrorEvent,
  RunFinishedEvent,
  RunStartedEvent,
  TextMessageContentEvent,
  TextMessageEndEvent,
  TextMessageStartEvent,
} from "@ag-ui/core";
import type { ChatView } from "@sweatpan.ts/chat/wire";

/** Canonical AG-UI custom event name carrying a complete conversation snapshot. */
export const CHAT_VIEW_EVENT = "chat-view";

/** AG-UI events produced by toAgUiEvents for a chat run. */
export type AgUiChatEvent =
  | RunStartedEvent
  | (TextMessageStartEvent & { role: "assistant" })
  | TextMessageContentEvent
  | TextMessageEndEvent
  | (Omit<CustomEvent, "value"> & { name: typeof CHAT_VIEW_EVENT; value: ChatView })
  | RunFinishedEvent
  | RunErrorEvent;
