import { z } from "zod";
import type {
  ChatCommand,
  ChatEventDecoder,
  ChatInteractionPartView,
  ChatQuestionView,
  ChatResolutionGrant,
  ChatRunEvent,
  ChatSampleDelta,
  ChatSampleDeltaSink,
  ChatStreamUpdate,
  ChatToolChildView,
  ChatToolInvocationView,
  ChatToolPartView,
  ChatTurnPartView,
  ChatTurnView,
  ChatView,
} from "./contracts.ts";

export type {
  ChatCommand,
  ChatEventDecoder,
  ChatInteractionPartView,
  ChatQuestionView,
  ChatResolutionGrant,
  ChatRunEvent,
  ChatSampleDelta,
  ChatSampleDeltaSink,
  ChatStreamUpdate,
  ChatToolChildView,
  ChatToolInvocationView,
  ChatToolPartView,
  ChatTurnPartView,
  ChatTurnView,
  ChatView,
};

const grant = z.object({
  requestId: z.string(),
  resolutionId: z.string(),
}) satisfies z.ZodType<ChatResolutionGrant>;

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
  z.object({
    type: z.literal("decline"),
    root: z.string(),
    execution: z.string(),
    grant,
    error: z.unknown(),
  }),
  z.object({ type: z.literal("continue"), root: z.string() }),
]) satisfies z.ZodType<ChatCommand>;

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
  z.object({ ...question, state: z.literal("declined"), error: z.unknown() }),
  z.object({ ...question, state: z.literal("blocked") }),
  z.object({ ...question, state: z.literal("cancelled") }),
]) satisfies z.ZodType<ChatQuestionView>;

/** Model-called or owned-child tool invocation identity. */
export const chatToolInvocationView = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("model"), callId: z.string() }),
  z.object({ kind: z.literal("owned"), execution: z.string() }),
]) satisfies z.ZodType<ChatToolInvocationView>;

/** Durable interaction nested inside its owning tool. */
export const chatInteractionPartView: z.ZodType<ChatInteractionPartView> = z.object({
  type: z.literal("interaction"),
  question: chatQuestionView,
});

/** Durable tool invocation with ordered nested children and discriminated state. */
export const chatToolPartView: z.ZodType<ChatToolPartView> = z.lazy(() => {
  const base = {
    type: z.literal("tool"),
    name: z.string(),
    program: z.string().optional(),
    invocation: chatToolInvocationView,
    parts: z.array(chatToolChildView),
  };
  return z.discriminatedUnion("state", [
    z.object({ ...base, state: z.literal("pending") }),
    z.object({ ...base, state: z.literal("running") }),
    z.object({ ...base, state: z.literal("completed"), result: z.unknown() }),
    z.object({ ...base, state: z.literal("cancelled") }),
  ]);
});

/** Ordered child of a durable tool execution. */
export const chatToolChildView: z.ZodType<ChatToolChildView> = z.lazy(() =>
  z.union([chatToolPartView, chatInteractionPartView]),
);

/** Ordered text or tool observation on a durable assistant message. */
export const chatTurnPartView: z.ZodType<ChatTurnPartView> = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  chatToolPartView,
]);

/** Read-only projection of one admitted turn. */
export const chatTurnView = z.object({
  execution: z.string(),
  prompt: z.string(),
  command: z.string(),
  status: z.enum(["running", "completed", "cancelled"]),
  messages: z.array(
    z.object({ role: z.literal("assistant"), id: z.string(), parts: z.array(chatTurnPartView) }),
  ),
}) satisfies z.ZodType<ChatTurnView>;

/** Complete conversation snapshot; empty conversations have latest null. */
export const chatView = z.object({
  thread: z.string(),
  latest: z.string().nullable(),
  turns: z.array(chatTurnView),
}) satisfies z.ZodType<ChatView>;

/** Walk all durable questions inside a list of assistant or tool parts in recorded order. */
export function* iterateChatPartQuestions(
  parts: readonly (ChatTurnPartView | ChatToolChildView)[],
): IterableIterator<ChatQuestionView> {
  for (const part of parts) {
    if (part.type === "interaction") {
      yield part.question;
    } else if (part.type === "tool") {
      yield* iterateChatPartQuestions(part.parts);
    }
  }
}

/** Decode a native ChatRunEvent frame into client session updates. */
export function decodeNativeChatEvent(frame: unknown): readonly ChatStreamUpdate[] {
  if (!frame || typeof frame !== "object" || !("type" in frame)) {
    throw new Error("Invalid chat frame");
  }
  switch (frame.type) {
    case "started":
      return [];
    case "text-delta":
      if (!("messageId" in frame) || typeof frame.messageId !== "string") {
        throw new Error("Invalid text identity");
      }
      if (!("delta" in frame) || typeof frame.delta !== "string") {
        throw new Error("Invalid text delta");
      }
      return [{ type: "text-delta", messageId: frame.messageId, delta: frame.delta }];
    case "view":
      if (!("view" in frame)) {
        throw new Error("Invalid chat view frame");
      }
      return [{ type: "view", value: frame.view }];
    case "finished":
      if (!("thread" in frame) || typeof frame.thread !== "string") {
        throw new Error("Invalid chat confirmation");
      }
      if (!("view" in frame)) {
        throw new Error("Invalid finished chat view");
      }
      return [
        { type: "view", value: frame.view },
        { type: "confirmed", thread: frame.thread },
      ];
    case "error":
      return [
        {
          type: "error",
          message:
            "message" in frame && typeof frame.message === "string"
              ? frame.message
              : "Chat request failed",
        },
      ];
    default:
      return [];
  }
}
