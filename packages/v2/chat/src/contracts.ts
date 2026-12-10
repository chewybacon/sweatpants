import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { Operation, Outcome } from "@standard-durability/core";
import type { OwnedJournal } from "@sweatpan.ts/durable";
import type { Stream } from "@sweatpan.ts/runtime";
import type {
  ChatContent,
  ModelResponse,
  ChatToolCall,
  ChatAssistantMessage,
  ChatMessage,
  ChatToolDefinition,
  ModelGenerationOptions,
  ModelInfo,
  ModelRequest,
} from "@sweatpan.ts/providers";

/** Explicit provider/model identity. Host resolution must pin its configuration for durable use. */
export interface ModelSelection {
  readonly provider: string;
  readonly api: string;
  readonly id: string;
}

/** Accepted conversation history with provenance for every assistant message. */
export type ChatHistoryMessage =
  | Exclude<ChatMessage, ChatAssistantMessage>
  | (ChatAssistantMessage & { readonly model: ModelSelection });

/** Input to context assembly. This does not mutate or compact accepted history. */
export interface ChatInferenceOptions {
  readonly model: ModelInfo;
  readonly history: readonly ChatHistoryMessage[];
  readonly tools: readonly ChatToolDefinition[];
  readonly options?: ModelGenerationOptions;
  /** Default reject. Explicitly omit foreign reasoning and clear foreign tool thought signatures. */
  readonly foreignReasoning?: "reject" | "omit";
}

/** Journal this complete value as the model effect input, before provider dispatch. */
export interface ChatInference {
  readonly model: ModelSelection;
  readonly request: ModelRequest;
}

/** Detached, complete prefix to summarize. Journal this input with its summary result.
 * The exact prefix anchors application to the same conversation view, not merely an offset. */
export interface ChatCompactionRequest {
  readonly prefix: readonly ChatHistoryMessage[];
}

/** Scoped context-preparation operations, interpreted through ordinary createApi composition. */
export interface ChatContext<Y> {
  /** Build the next model request in the caller's scope. Middleware may transform
   * history or replace preparation. No provider dispatch or persistence is implied. */
  prepare(input: ChatInferenceOptions): Operation<ChatInference, Y>;
}

/** One catalog entry and its already-granted Guest operation. Description is model
 * data; importing a declaration does not install host authority. */
export interface ChatLoopTool {
  readonly definition: ChatToolDefinition;
  /** Invoke through domain capabilities. Format authored success/failure as model
   * content explicitly; thrown delivery failures must propagate without conversion. */
  call(
    call: ChatToolCall,
  ): Operation<{ readonly content: ChatContent; readonly isError: boolean }, CapabilityRequest>;
}

/** One completed batch member, correlated by model call identity. */
export interface ChatToolResult {
  readonly toolCallId: string;
  readonly content: ChatContent;
  readonly isError: boolean;
}

/** A domain sampling request, before host-side preparation. */
export interface ChatLoopRequest {
  /** Zero-based round within this invocation; not a mutable middleware counter. */
  readonly round: number;
  readonly history: readonly ChatHistoryMessage[];
  readonly tools: readonly ChatToolDefinition[];
  /** Optional portable generation overrides (for example `responseFormat` or `toolChoice`). */
  readonly options?: ModelGenerationOptions;
}

/** Accepted sample provenance and complete response supplied by the host exchange. */
export interface ChatLoopSample {
  readonly model: ModelSelection;
  readonly response: ModelResponse;
}

/** Semantic loop progress. Application policy selects which fields may reach clients.
 * Tool/batch start records dispatch intent, not external delivery. Batch-mode tool
 * completions are observed after joining, in model-call order, not execution order. */
export type ChatLoopEvent =
  | {
      readonly type: "assistant";
      readonly round: number;
      readonly message: ChatAssistantMessage & { readonly model: ModelSelection };
    }
  | {
      readonly type: "tool-batch-started";
      readonly round: number;
      readonly calls: readonly ChatToolCall[];
    }
  | { readonly type: "tool-started"; readonly round: number; readonly call: ChatToolCall }
  | {
      readonly type: "tool-completed";
      readonly round: number;
      readonly call: ChatToolCall;
      readonly content: ChatContent;
      readonly isError: boolean;
    };

/** Guest orchestration inputs. Pin catalog and consumption order; sampling policy lives on the Host. */
export type ChatStreamOptions = {
  readonly history: readonly ChatHistoryMessage[];
  /** Yield a domain exchange, not native runtime/API work. The host prepares/counts
   * context, consumes the provider and accepts the response or policy denial with provenance. */
  sample(
    request: ChatLoopRequest,
  ): Operation<Outcome<ChatLoopSample, ChatSamplingError>, CapabilityRequest>;
} & (
  | {
      readonly tools: readonly ChatLoopTool[];
      readonly executeTools?: never;
      readonly allowUnknownToolNames?: never;
    }
  | {
      readonly tools: readonly Pick<ChatLoopTool, "definition">[];
      /** Delegate unknown names to the batch executor for correlated rejection results. */
      readonly allowUnknownToolNames?: boolean;
      /** Run the entire nonempty validated call set through domain exchanges.
       * Choose sequential or owned-concurrent execution in assembly. Return exactly
       * one result per call ID; return order may differ. No per-tool callbacks run
       * in this mode. Unknown/duplicate/missing IDs reject before publishing any
       * completion or appending tool history. A throw is not an authored result.
       */
      executeTools(
        calls: readonly ChatToolCall[],
      ): Operation<readonly ChatToolResult[], CapabilityRequest>;
    }
);

/** Terminal response and complete logical history, including all correlated tool results. */
export interface ChatLoopResult {
  readonly response: ModelResponse;
  readonly history: readonly ChatHistoryMessage[];
  readonly rounds: number;
}

/** Convenience runner options; runChat drains streamChat through this callback. */
export type ChatLoopOptions = ChatStreamOptions & {
  /** Optional domain callback receiving detached progress data. For recoverable
   * presentation, yield a recorded effect; direct side effects repeat on replay.
   * Failures propagate. Pin callback presence/order as part of the program contract. */
  event?(event: ChatLoopEvent): Operation<void, CapabilityRequest>;
};

/** An expected sampling policy rejection, accepted as data rather than a delivery failure. */
export interface ChatSamplingError {
  readonly code: string;
  readonly message: string;
  /** Retain a completed inference when policy denies its requested continuation. */
  readonly sample?: ChatLoopSample;
}

/** Host model policy. Accepted sampling records retain the selected identity. */
export interface ChatModel<Y> {
  /** Select full model configuration before preparation/provider acquisition. */
  select(request: ChatLoopRequest): Operation<ModelInfo, Y>;
}

/** Host sampling boundary. Stream-first: pull text deltas until the terminal Outcome.
 * Use drainSample() when a caller only needs the final Outcome. Exceptions remain delivery failures. */
export interface ChatSampling<Y, Sample extends ChatLoopSample = ChatLoopSample> {
  stream(request: ChatLoopRequest): Stream<string, Outcome<Sample, ChatSamplingError>, Y>;
}

/** Bind the model facade and stream-first inference driver once at the Host assembly boundary. */
export interface ChatSamplingDriver<Y, Sample extends ChatLoopSample = ChatLoopSample> {
  readonly model: ChatModel<Y>;
  /** Prepare/count context and stream text deltas using this selected configuration,
   * returning matching model provenance as the terminal value. */
  stream(model: ModelInfo, request: ChatLoopRequest): Stream<string, Sample, Y>;
}

/** Disposable text preview delta emitted while a root sample is active. */
export type ChatSampleDelta = { readonly messageId: string; readonly delta: string };

/** Signal-compatible sink for ephemeral root-sample text deltas. */
export interface ChatSampleDeltaSink {
  send(value: ChatSampleDelta): void;
}

/** Exact authority offered for one unresolved request. */
export interface ChatResolutionGrant {
  readonly requestId: string;
  readonly resolutionId: string;
}

/** A validated conversation mutation. */
export type ChatCommand =
  | {
      readonly type: "message";
      readonly command: string;
      readonly prompt: string;
      readonly after: string | null;
    }
  | {
      readonly type: "answer";
      readonly root: string;
      readonly execution: string;
      readonly grant: ChatResolutionGrant;
      readonly value: unknown;
    }
  | {
      /** Answer an open question with an authored domain failure (`{ ok: false, error }`). */
      readonly type: "decline";
      readonly root: string;
      readonly execution: string;
      readonly grant: ChatResolutionGrant;
      readonly error: unknown;
    }
  | { readonly type: "continue"; readonly root: string };

/** One question's wire representation, before client schema decoding. */
export type ChatQuestionView = {
  readonly id: string;
  readonly execution: string;
  readonly root: string;
  readonly program: string;
  readonly effect: string;
  readonly input: unknown;
} & (
  | { readonly state: "open"; readonly grant: ChatResolutionGrant }
  | { readonly state: "answered"; readonly value: unknown }
  /** Accepted domain decline: the tool received `{ ok: false, error }`. */
  | { readonly state: "declined"; readonly error: unknown }
  | { readonly state: "blocked" }
  | { readonly state: "cancelled" }
);

/** Invocation identity for a recorded tool part. */
export type ChatToolInvocationView =
  | { readonly kind: "model"; readonly callId: string }
  | { readonly kind: "owned"; readonly execution: string };

/** One ordered child of a durable tool execution. */
export type ChatToolChildView = ChatToolPartView | ChatInteractionPartView;

/** One durable interaction nested inside its owning tool. */
export type ChatInteractionPartView = {
  readonly type: "interaction";
  readonly question: ChatQuestionView;
};

/** One durable tool invocation with ordered nested children and discriminated state. */
export type ChatToolPartView = {
  readonly type: "tool";
  readonly name: string;
  /** Durable program ID once admitted as an execution; omitted while still pending model dispatch. */
  readonly program?: string;
  readonly invocation: ChatToolInvocationView;
  readonly parts: readonly ChatToolChildView[];
} & (
  | { readonly state: "pending" }
  | { readonly state: "running" }
  | { readonly state: "completed"; readonly result: unknown }
  | { readonly state: "cancelled" }
);

/** One ordered text or tool part of a durable assistant message. */
export type ChatTurnPartView = { readonly type: "text"; readonly text: string } | ChatToolPartView;

/** One admitted conversation turn. */
export interface ChatTurnView {
  readonly execution: string;
  readonly prompt: string;
  readonly command: string;
  readonly status: "running" | "completed" | "cancelled";
  readonly messages: readonly {
    readonly role: "assistant";
    readonly id: string;
    readonly parts: readonly ChatTurnPartView[];
  }[];
}

/** Portable conversation wire snapshot. */
export interface ChatView {
  readonly thread: string;
  readonly latest: string | null;
  readonly turns: readonly ChatTurnView[];
}

/** Semantic event emitted by a host-owned chat run. Successful runs always end with
 * a finished event carrying the ending ChatView snapshot. */
export type ChatRunEvent =
  | { readonly type: "started"; readonly thread: string; readonly runId: string }
  | { readonly type: "text-delta"; readonly messageId: string; readonly delta: string }
  | { readonly type: "view"; readonly view: ChatView }
  | {
      readonly type: "finished";
      readonly thread: string;
      readonly runId: string;
      readonly view: ChatView;
    }
  | { readonly type: "error"; readonly message: string };

/** A decoded wire frame can carry both a view and its confirmation. A view alone is not a receipt. */
export type ChatStreamUpdate =
  | { readonly type: "text-delta"; readonly messageId: string; readonly delta: string }
  | { readonly type: "view"; readonly value: unknown }
  | { readonly type: "confirmed"; readonly thread: string }
  | { readonly type: "error"; readonly message: string };

/** Interpret one parsed wire frame. Ignore unrelated frames by returning an empty array. */
export type ChatEventDecoder = (frame: unknown) => readonly ChatStreamUpdate[];

/** Journal shape used by recorded chat turns and their owned tool children. */
export type ChatOwnedJournal<R, Y> = OwnedJournal<
  R,
  CapabilityRequest,
  unknown,
  string,
  unknown,
  Y
>;

/** One retained reservation, including replayable admission input. */
export interface ChatConversationTurnRecord {
  readonly execution: string;
  readonly program: string;
  readonly ordinal: number;
  readonly command: string;
  readonly prompt: string;
  readonly previous: string | null;
  readonly input: unknown;
}

/** Conversation catalog with atomic reservation and checked root ownership.
 * Storage adapters implement it; the agent conversation drives turns through it. */
export interface ChatConversationStore<Y> {
  /** Reuse identical commands; otherwise prepare outside the atomic predecessor reservation. */
  reserveTurn(request: {
    readonly conversation: string;
    readonly program: string;
    readonly command: string;
    readonly prompt: string;
    readonly after: string | null;
    readonly prepareInput: (
      previous: ChatConversationTurnRecord | undefined,
    ) => Operation<unknown, Y>;
  }): Operation<ChatConversationTurnRecord, Y>;
  /** Read retained turns in ordinal order without executing them. */
  listTurns(
    conversation: string,
  ): Operation<
    readonly Pick<ChatConversationTurnRecord, "execution" | "ordinal" | "command" | "prompt">[],
    Y
  >;
  /** Reject roots outside this conversation or pinned to a different program. */
  openTurnJournal(
    conversation: string,
    execution: string,
    program: string,
  ): Operation<ChatOwnedJournal<ChatLoopResult, Y>, Y>;
}
