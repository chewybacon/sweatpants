import type { Operation } from "@standard-durability/core";
import { z } from "zod";

/** Input to a chat run adapter. Execute only inside the attempt owner’s scope. */
export interface ChatRunOptions<Y> {
  readonly thread: string;
  readonly command: ChatCommand | null;
  execute(
    command: ChatCommand | null,
    publishText: (snapshot: string) => void,
  ): Operation<ChatView, Y>;
}

/** Canonical AG-UI custom event carrying a complete conversation view. */
export const CHAT_VIEW_EVENT = "chat-view";
const grant = z.object({ requestId: z.string(), resolutionId: z.string() });
/** Exact authority offered for one unresolved request. */
export type ChatResolutionGrant = z.infer<typeof grant>;

/** Validated mutation envelope; message prompts are trimmed before admission. */
export const chatCommand = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message"),
    command: z.uuid(),
    prompt: z.string().trim().min(1).max(8000),
    after: z.string().nullable(),
  }),
  z.object({
    type: z.literal("answer"),
    root: z.string(),
    execution: z.string(),
    grant,
    value: z.unknown(),
  }),
  z.object({ type: z.literal("continue"), root: z.string() }),
]);
/** A validated conversation mutation. */
export type ChatCommand = z.infer<typeof chatCommand>;
const question = {
  id: z.string(),
  execution: z.string(),
  root: z.string(),
  program: z.string(),
  effect: z.string(),
  input: z.unknown(),
};
/** Durable question observation; only open questions carry answer authority. */
export const chatQuestionView = z.discriminatedUnion("state", [
  z.object({ ...question, state: z.literal("open"), grant }),
  z.object({ ...question, state: z.literal("answered"), value: z.unknown() }),
  z.object({ ...question, state: z.literal("blocked") }),
  z.object({ ...question, state: z.literal("cancelled") }),
]);
/** One question's wire representation, before client schema decoding. */
export type ChatQuestionView = z.infer<typeof chatQuestionView>;
/** Ordered text or tool observation; result is null until completion. */
export const chatTurnPartView = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), id: z.string(), text: z.string() }),
  z.object({
    type: z.literal("tool"),
    id: z.string(),
    name: z.string(),
    status: z.enum(["running", "completed", "cancelled"]),
    questions: z.array(chatQuestionView),
    result: z.unknown(),
  }),
]);
/** One ordered part of a durable turn. */
export type ChatTurnPartView = z.infer<typeof chatTurnPartView>;
/** Read-only projection of one admitted turn. */
export const chatTurnView = z.object({
  execution: z.string(),
  prompt: z.string(),
  status: z.enum(["running", "completed", "cancelled"]),
  parts: z.array(chatTurnPartView),
});
/** One admitted conversation turn. */
export type ChatTurnView = z.infer<typeof chatTurnView>;
/** Complete conversation snapshot; empty conversations have latest null. */
export const chatView = z.object({
  thread: z.string(),
  latest: z.string().nullable(),
  turns: z.array(chatTurnView),
});
/** Portable conversation wire snapshot. */
export type ChatView = z.infer<typeof chatView>;
