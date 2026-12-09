import type { ComponentType, ReactNode } from "react";
import type { Operation } from "@standard-durability/core";
import type {
  ChatEventDecoder,
  ChatPhase,
  ChatThreadSummary,
  Messages,
  ToolInteractionView,
  ToolPart,
} from "@sweatpan.ts/chat-client";
import type { ChatClient, ChatViewSnapshot } from "@sweatpan.ts/chat-client/view";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ElicitMetadata } from "@sweatpan.ts/tools/participant";
import type {
  DECLINE_BRAND,
  InteractionInstruction,
  RespondingProps,
  TOOL_UI,
  ToolUIInternals,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Chat session
// ---------------------------------------------------------------------------

/** Configuration for `useChat`. Interaction contracts are derived from `tools`. */
export interface UseChatConfig {
  readonly endpoint: string;
  /** Tool UIs whose contracts decode interaction inputs in this session. */
  readonly tools?: readonly ToolUI[];
  /** Override the native event decoder for a custom endpoint. */
  readonly decodeEvent?: ChatEventDecoder;
}

/** Lean reactive chat session returned by `useChat`. */
export interface ChatSession {
  /** Total session phase; `unconfirmed` carries `retry`/`check`, `paused` carries `resume`. */
  readonly phase: ChatPhase;
  readonly messages: Messages;
  readonly error?: string;
  /** Send a prompt; inert unless `phase.kind === "idle"`. */
  readonly send: (prompt: string) => Promise<void>;
  /** Read durable state without retrying or clearing a retained command. */
  readonly refresh: () => Promise<void>;
  readonly threads: {
    readonly current?: string;
    readonly list: readonly ChatThreadSummary[];
    /** Start and select a fresh thread; inert while a request is in flight. */
    readonly create: () => Promise<void>;
    /** Select a saved thread; inert while a request is in flight. */
    readonly select: (id: string) => Promise<void>;
  };
}

// ---------------------------------------------------------------------------
// Tool UI declarations
// ---------------------------------------------------------------------------

/** Per-tool display copy passed through to `renderTool` / `render`. */
export interface ToolUICopy {
  /** Display heading for this tool, or `false` to hide it. */
  readonly label?: string | false;
  readonly working?: string;
  readonly waiting?: string;
  readonly completed?: string;
}

/** Completed tool invocation. */
type CompletedToolPart = Extract<ToolPart, { readonly state: "completed" }>;

/** Props passed to a tool's `result` component. */
export interface ToolResultRenderProps<R = unknown> {
  /** Result accepted by the contract's result schema. */
  readonly value: R;
  readonly part: CompletedToolPart;
}

/** Props passed to a tool-level `render` frame or a caller `renderTool`. */
export interface ToolUIRenderProps<R = unknown> {
  readonly part: ToolPart;
  readonly nested: boolean;
  readonly copy?: ToolUICopy;
  /** Ordered nested interactions and child tools. */
  readonly children: ReactNode;
  /** Rendered `result` component, or null unless completed with a registered `result`. */
  readonly result: ReactNode | null;
  /** Validated completed result, or undefined until completed and accepted by the schema. */
  readonly value?: R;
}

/** Explicit domain decline returned from a generator via `ctx.decline(error)`.
 * Branded so ordinary replies shaped like `{ ok: false, error }` never collide. */
export interface InteractionDecline<E = unknown> {
  readonly [DECLINE_BRAND]: true;
  readonly error: E;
}

/** Props passed to a single-step interaction component for one declared elicitation.
 * `onDecline` is defined only when the interaction's source supports domain declines. */
export type InteractionComponentProps<E> =
  E extends EffectDefinition<infer C, unknown, unknown, infer A, infer F>
    ? C extends Record<string, unknown>
      ? C & {
          readonly onRespond: (value: A) => void;
          readonly onDecline?: (reason?: F) => void;
          readonly isDisabled: boolean;
        }
      : never
    : never;

/** Single-step React component for an elicitation. Renders directly (SSR-safe) while the
 * interaction is waiting with idle delivery, including while `isDisabled`. */
export type InteractionComponent<E> =
  InteractionComponentProps<E> extends never ? never : ComponentType<InteractionComponentProps<E>>;

/** Context passed to a multi-step generator handler. */
export interface InteractionRenderContext {
  /** Render a component for this interaction and suspend until it calls `onRespond(value)`.
   * `isDisabled` is injected reactively by the framework (OR'd with any explicit `isDisabled` prop). */
  render<Props extends RespondingProps>(
    component: ComponentType<Props>,
    props: Omit<Props, "onRespond" | "isDisabled"> &
      Partial<Pick<Props, Extract<keyof Props, "isDisabled">>>,
  ): Operation<Parameters<Props["onRespond"]>[0], InteractionInstruction>;
  /** Register local cleanup run when the handler finishes, the interaction leaves waiting, or the view unmounts. */
  ensure(cleanup: () => void): Operation<void, InteractionInstruction>;
  /** Return this from a generator to decline the interaction with an authored domain error. */
  decline<E = unknown>(error?: E): InteractionDecline<E>;
  /** Latest session-bound view of the interaction. */
  readonly interaction: ToolInteractionView;
}

/** Multi-step generator handler using `yield* ctx.render(...)`. Return a reply value or `ctx.decline(error)`. */
export type InteractionGenerator<E> =
  E extends EffectDefinition<infer C, unknown, unknown, infer A, infer F>
    ? (
        input: C,
        ctx: InteractionRenderContext,
      ) => Operation<A | InteractionDecline<F>, InteractionInstruction>
    : never;

/** A single-step component or a multi-step `function*` generator for one elicitation. */
export type InteractionHandler<E> = InteractionComponent<E> | InteractionGenerator<E>;

/** Total phase of an interaction after local submission or server settlement.
 * When the effect defines `resolve`, `sending` and `unconfirmed` carry the resolved `value: R`. */
export type InteractionSummaryPhase<R, F> =
  | { readonly phase: "sending"; readonly value: R }
  | {
      readonly phase: "unconfirmed";
      readonly value: R;
      readonly error?: string;
      readonly retry?: () => Promise<void>;
      readonly check?: () => Promise<void>;
    }
  | { readonly phase: "replied"; readonly value: R }
  | { readonly phase: "declining"; readonly reason: F }
  | {
      readonly phase: "decline-unconfirmed";
      readonly reason: F;
      readonly error?: string;
      readonly retry?: () => Promise<void>;
      readonly check?: () => Promise<void>;
    }
  | { readonly phase: "declined"; readonly reason: F }
  | { readonly phase: "cancelled" }
  | { readonly phase: "failed"; readonly error?: string };

/** Props passed to a `summary` component. */
export type InteractionSummaryProps<E> =
  E extends EffectDefinition<infer C, infer R, unknown, unknown, infer F>
    ? { readonly input: C } & InteractionSummaryPhase<R, F>
    : never;

/** Single configuration object for `defineToolUI(contract, config)`. */
export interface ToolUIConfig<L extends Record<string, EffectDefinition>, R> {
  /** Single-step components or multi-step `function*` generators keyed by elicit alias. */
  readonly interactions?: { readonly [K in keyof L]?: InteractionHandler<L[K]> };
  /** Summary renderers for in-flight, unconfirmed, replied, declined, cancelled or failed interactions. */
  readonly summary?: { readonly [K in keyof L]?: ComponentType<InteractionSummaryProps<L[K]>> };
  /** Validated completed result renderer. */
  readonly result?: ComponentType<ToolResultRenderProps<R>>;
  /** Optional custom framing around this tool's children and result (overrides `renderTool`). */
  readonly render?: ComponentType<ToolUIRenderProps<R>>;
  /** Optional display copy metadata passed through to `renderTool` / `render`. */
  readonly copy?: ToolUICopy;
}

/** Immutable tool UI declared with `defineToolUI`. Owns no runtime, client or reply authority. */
export interface ToolUI {
  /** Durable program ID (`contract.id`). */
  readonly program: string;
  /** @internal */
  readonly [TOOL_UI]: ToolUIInternals;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Diagnostic emitted when a generator handler throws or a reply/decline cannot be delivered. */
export interface ToolUIError {
  readonly program: string;
  readonly effect: string;
  /** Interaction ID. */
  readonly interaction: string;
  readonly error: unknown;
}

/** Situations `<ToolView>` delegates to `fallback`. */
export type ToolViewFallback =
  | { readonly kind: "unregistered-tool"; readonly interaction: ToolInteractionView }
  | { readonly kind: "unregistered-interaction"; readonly interaction: ToolInteractionView }
  | {
      readonly kind: "error";
      readonly interaction: ToolInteractionView;
      readonly error: unknown;
    }
  | { readonly kind: "invalid-result"; readonly part: CompletedToolPart };

/** Props for `<ToolView>`. */
export interface ToolViewProps {
  readonly part: ToolPart;
  readonly tools: readonly ToolUI[];
  readonly nested?: boolean;
  /** Optional outer frame component. A tool-level `render` takes precedence. */
  readonly renderTool?: ComponentType<ToolUIRenderProps>;
  /** Optional renderer for unregistered tools/interactions, handler errors, and invalid results.
   * Defaults to `<p role="status">` / `<p role="alert">`. */
  readonly fallback?: (info: ToolViewFallback) => ReactNode;
  /** Optional hook when a generator handler or reply/decline callback fails. Defaults to `console.error`. */
  readonly onError?: (failure: ToolUIError) => void;
}

// ---------------------------------------------------------------------------
// Internal subpath (`@sweatpan.tsx/chat/internal`)
// ---------------------------------------------------------------------------

/** The embedding application owns initial refresh, client and transport lifetime. */
export interface ChatProviderProps<V, Command, Receipt> {
  readonly client: ChatClient<V, Command, Receipt>;
  readonly children?: ReactNode;
}

/** Shared observation and explicit commands, with no implicit execution policy. */
export type ChatState<V, Command, Receipt> = ChatViewSnapshot<V> &
  Pick<ChatClient<V, Command, Receipt>, "respond" | "refresh">;

export interface ReactElicitCapabilities<Y> {
  render<Props extends RespondingProps>(
    component: ComponentType<Props>,
    props: Omit<Props, "onRespond">,
  ): Operation<Parameters<Props["onRespond"]>[0], Y>;
}

export interface ElicitRender {
  readonly id: string;
  readonly interaction: ElicitMetadata;
  readonly node: ReactNode;
}

/** Frontend-local external store. Nodes are never serialized into public history. */
export interface ElicitRenderSource {
  getSnapshot(): readonly ElicitRender[];
  subscribe(notify: () => void): () => void;
}

export interface ElicitViewsProps {
  readonly host: ElicitRenderSource;
  readonly execution?: string;
}
