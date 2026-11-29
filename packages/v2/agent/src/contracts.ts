import type { Operation, OperationMiddleware } from "@standard-durability/core";
import type {
  ChatCommand,
  ChatLoopResult,
  ChatRunEvent,
  ChatSampling,
  ChatView,
} from "@sweatpan.ts/chat";
import type {
  ChatConversation,
  ChatConversationStore,
  ChatProgram,
  ChatProgramBinding,
  ChatRun,
  RecordedChatExecution,
} from "@sweatpan.ts/chat-host";
import type { GuestPlacement } from "@sweatpan.ts/execution";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type { Runtime, Stream, StreamingRun } from "@sweatpan.ts/runtime";
import type { EffectionYield } from "@sweatpan.ts/runtime-effection";
import type { BoundTool } from "./types.ts";

// Each body takes its own normalized input and grants. The inventory stores it
// without exposing an operation that could invoke it with another tool's grants.
export type AgentTool = Omit<BoundTool, "body"> & {
  readonly body: (...args: never[]) => ReturnType<BoundTool["body"]>;
};

export type AgentRun<R, Y> = Omit<
  ChatProgramBinding<R, Y>,
  "tools" | "descendantInteractionContracts" | "recovery" | "matches"
> & {
  /** Called in each child host scope, never during model inventory construction. */
  readonly installEffects?: (effects: EffectCapabilities<Y>) => Operation<void, Y>;
};

export interface AgentDefinition {
  bind<R, Y>(
    runtime: Runtime<Y>,
    program: ChatProgram<R>,
    run: AgentRun<R, Y>,
  ): RecordedChatExecution<R, Y>;
}

/** Supply one fresh run per valid HTTP chat request. */
export interface ChatHttpHandlersOptions<Y, Event = unknown> {
  createRun(thread: string, command: ChatCommand | null): StreamingRun<ChatView, Event, Y>;
}

/** Web-standard request and route parameters for a threaded chat endpoint. */
export interface ChatHttpRouteContext {
  readonly request: Request;
  readonly params: { readonly thread: string };
}

/** Web-standard handlers for a threaded chat endpoint backed by Durable Streams SSE. */
export interface ChatHttpHandlers {
  GET(context: ChatHttpRouteContext): Promise<Response>;
  POST(context: ChatHttpRouteContext): Promise<Response>;
  ANY(): Response;
}

/** Direct per-child effect installer, run in every tool host scope (including authored children). */
export type ChatAppEffectsInstaller<Y> = (context: {
  readonly effects: EffectCapabilities<Y>;
  readonly sampling: ChatSampling<Y>;
}) => Operation<void, Y>;

/** Optional stream projection applied by the app's default HTTP handlers (e.g. `toAgUiEvents`). */
export type ChatEventProjector<Y> = (
  source: Stream<ChatRunEvent, void, Y>,
) => Stream<unknown, void, Y>;

/** Portable application wiring. Resources acquired by openStore belong to the run scope. */
export interface ChatAppConfig<Y> {
  readonly id: string;
  readonly system: string;
  readonly tools: readonly AgentTool[];
  readonly openStore: () => Operation<ChatConversationStore<Y>, Y>;
  readonly sampling: () => Operation<ChatSampling<Y>, Y>;
  /** Optional direct per-child effect installer(s), run in every tool host scope. */
  readonly effects?:
    | ChatAppEffectsInstaller<NoInfer<Y>>
    | readonly ChatAppEffectsInstaller<NoInfer<Y>>[];
  /** Optional scoped sampling middleware (for example, `limitChatRounds(6)`). */
  readonly samplingMiddleware?: readonly OperationMiddleware<ChatSampling<NoInfer<Y>>>[];
  readonly configureConversation?: (
    conversation: ChatConversation<NoInfer<Y>>,
  ) => Operation<void, NoInfer<Y>>;
  /** Optional stream projection for the default HTTP handlers (for example, `toAgUiEvents`). */
  readonly projectEvents?: ChatEventProjector<Y>;
  /** Optional guest placement (for example, Node worker threads). Defaults to in-process. */
  readonly placement?: GuestPlacement<Y>;
  /** Optional public-safe error message used when a run fails or is cancelled. */
  readonly errorMessage?: string;
}

/** A portable chat assembly; construction opens no store and starts no model work. */
export interface ChatApp<Y> {
  readonly program: ChatProgram<ChatLoopResult>;
  readonly handlers: ChatHttpHandlers;
  /** Construct one command attempt with independent readers; null means read only. */
  createRun(thread: string, command: ChatCommand | null): ChatRun<Y>;
}

/** Explicit Node preset configuration. Version id when replay-visible behavior changes. */
export interface NodeChatAppConfig {
  readonly id: string;
  readonly database: string;
  readonly model: string;
  readonly system: string;
  readonly tools: readonly AgentTool[];
  /** Optional direct per-child effect installer(s), receiving `{ effects, sampling }`. */
  readonly effects?:
    | ChatAppEffectsInstaller<EffectionYield>
    | readonly ChatAppEffectsInstaller<EffectionYield>[];
  /** Optional scoped sampling middleware (for example, `[limitChatRounds(6)]`). */
  readonly samplingMiddleware?: readonly OperationMiddleware<ChatSampling<EffectionYield>>[];
  readonly configureConversation?: (
    conversation: ChatConversation<EffectionYield>,
  ) => Operation<void, EffectionYield>;
  /** Optional stream projection for the default HTTP handlers (for example, `toAgUiEvents`). */
  readonly projectEvents?: ChatEventProjector<EffectionYield>;
  /** Trusted Node worker entry registering this app's guest programs. */
  readonly worker?: URL;
  /** Optional public-safe error message used when a run fails or is cancelled. */
  readonly errorMessage?: string;
}

/** Pinned program ID and tool inventory served inside a Node chat worker entry. */
export interface ChatWorkerConfig {
  readonly id: string;
  readonly tools: readonly AgentTool[];
}
