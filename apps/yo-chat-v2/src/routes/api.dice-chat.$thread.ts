import { createFileRoute } from "@tanstack/react-router";
import { diceChatHandlers } from "../server/chat.ts";
export const Route = createFileRoute("/api/dice-chat/$thread")({
  server: { handlers: diceChatHandlers },
});
