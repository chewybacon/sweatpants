import { createFileRoute } from "@tanstack/react-router";
import { Chat } from "../chat/Chat.tsx";
export const Route = createFileRoute("/")({ component: Chat });
