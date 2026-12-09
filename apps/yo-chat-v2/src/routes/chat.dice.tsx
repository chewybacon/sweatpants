import { createFileRoute } from "@tanstack/react-router";
import { DiceChat } from "../dice/DiceChat.tsx";
export const Route = createFileRoute("/chat/dice")({ component: DiceChat });
