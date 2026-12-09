import { createFileRoute } from "@tanstack/react-router";
import { chatHandlers } from "../server/chat.ts";
export const Route = createFileRoute("/api/chat/$thread")({ server: { handlers: chatHandlers } });
