import { CHAT_VIEW_EVENT } from "@sweatpan.ts/protocols";
import type { ChatStreamUpdate } from "./contracts.ts";

/** Translate only the AG-UI events used by a browser chat session. */
export function decodeAgUiChatEvent(frame: unknown): readonly ChatStreamUpdate[] {
  if (!frame || typeof frame !== "object" || !("type" in frame)) {
    throw new Error("Invalid AG-UI frame");
  }
  switch (frame.type) {
    case "RUN_ERROR":
      return [
        {
          type: "error",
          message:
            "message" in frame && typeof frame.message === "string"
              ? frame.message
              : "Chat request failed",
        },
      ];
    case "TEXT_MESSAGE_START":
      return [{ type: "text-start" }];
    case "TEXT_MESSAGE_CONTENT":
      if (!("delta" in frame) || typeof frame.delta !== "string") {
        throw new Error("Invalid AG-UI text delta");
      }
      return [{ type: "text-delta", delta: frame.delta }];
    case "CUSTOM":
      return "name" in frame && frame.name === CHAT_VIEW_EVENT && "value" in frame
        ? [{ type: "view", value: frame.value }]
        : [];
    case "RUN_FINISHED":
      if (!("threadId" in frame) || typeof frame.threadId !== "string") {
        throw new Error("Invalid AG-UI confirmation");
      }
      return [{ type: "confirmed", thread: frame.threadId }];
    default:
      return [];
  }
}
