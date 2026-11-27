import type { ChatLoopResult, ChatSampling } from "@sweatpan.ts/chat";
import type { ChatCommand, ChatRunOptions, ChatView } from "@sweatpan.ts/protocols";
import type { AgUiRun } from "@sweatpan.ts/protocols-ag-ui";
import type { ChatHttpHandlers } from "@sweatpan.ts/protocols-http";
import type { z } from "zod";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type {
  ChatConversation,
  ChatConversationStore,
  ChatProgram,
  ChatProgramBinding,
  RecordedChatExecution,
} from "@sweatpan.ts/chat-host";
import type { StreamingRun, Runtime } from "@sweatpan.ts/runtime";
import type { Operation } from "@standard-durability/core";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type { ToolDefinition } from "@sweatpan.ts/tools";

type Effects = Record<string, EffectDefinition>;
export type BoundTool = ToolDefinition<z.ZodType, Effects, Effects, unknown>;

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

/** Model alias independent of the durable tool ID; descriptions remain on the tool. */
export type AgentToolEntry =
  | AgentTool
  | {
      readonly tool: AgentTool;
      readonly name: string;
    };

/** Portable application wiring. Resources acquired by openStore belong to the run scope. */
export interface ChatAppConfig<Y> {
  readonly id: string;
  readonly system: string;
  readonly tools: readonly AgentToolEntry[];
  readonly openStore: () => Operation<ChatConversationStore<Y>, Y>;
  readonly sampling: (publishText: (snapshot: string) => void) => Operation<ChatSampling<Y>, Y>;
}

/** Run-local assembly hooks, applied before command acceptance or execution. */
export interface ChatAppSetupContext<Y> {
  readonly conversation: ChatConversation<Y>;
  readonly sampling: ChatSampling<Y>;
  /** Register an installer run in each tool host scope, including authored children. */
  installEffects(installer: (effects: EffectCapabilities<Y>) => Operation<void, Y>): void;
}

/** Install domain middleware and tool effects for this run only. */
export type ChatAppSetup<Y> = (context: ChatAppSetupContext<Y>) => Operation<void, Y>;

/** An unstarted attempt which returns the durable view and emits JSON-serializable events. */
export type ChatRun<Y> = StreamingRun<ChatView, unknown, Y>;

/** Configure a different event protocol without changing command execution. */
export interface ChatRunAdapter<Y, Run extends ChatRun<Y>> {
  createRun(runtime: Runtime<Y>, options: ChatRunOptions<Y>): Run;
}

/** Event protocol selected when no run adapter is supplied. */
export type DefaultChatRun<Y> = AgUiRun<ChatView, ChatView, Y>;

/** A portable chat assembly; construction opens no store and starts no model work. */
export interface ChatApp<Y, Run extends ChatRun<Y> = DefaultChatRun<Y>> {
  readonly program: ChatProgram<ChatLoopResult>;
  readonly handlers: ChatHttpHandlers;
  /** Construct one command attempt with independent readers; null means read only. */
  createRun(thread: string, command: ChatCommand | null): Run;
}

/** Explicit Node preset configuration. Version id when replay-visible behavior changes. */
export interface NodeChatAppConfig {
  readonly id: string;
  readonly database: string;
  readonly model: string;
  readonly system: string;
  readonly tools: readonly AgentToolEntry[];
}
