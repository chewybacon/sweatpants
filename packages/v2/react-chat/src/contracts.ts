import type { ComponentType, ReactNode } from "react";
import type { Operation, Outcome } from "@standard-durability/core";
import type {
  HttpChatActions,
  HttpChatState,
  ToolPart,
  ToolPresentationQuestion,
  ToolPresentationSource,
} from "@sweatpan.ts/chat-client";
import type { ChatClient, ChatViewSnapshot } from "@sweatpan.ts/chat-client/view";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ElicitMetadata } from "@sweatpan.ts/tools/participant";
import type {
  PLUGIN_DECLINE_BRAND,
  PLUGIN_INTERNALS,
  PluginInstruction,
  RespondingProps,
  ToolPluginInternals,
} from "./types.ts";

/** The embedding application owns initial refresh, client and transport lifetime. */
export interface ChatProviderProps<V, Command, Receipt> {
  readonly client: ChatClient<V, Command, Receipt>;
  readonly children?: ReactNode;
}

/** Shared observation and explicit commands, with no implicit execution policy. */
export type ChatState<V, Command, Receipt> = ChatViewSnapshot<V> &
  Pick<ChatClient<V, Command, Receipt>, "answer" | "refresh">;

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

/** Explicit domain decline returned from an `onElicit` generator handler.
 * Branded internally so ordinary responses shaped like `{ ok: false, error }` never collide. */
export interface PluginDecline<E = unknown> {
  readonly [PLUGIN_DECLINE_BRAND]: true;
  readonly ok: false;
  readonly error: E;
}

/** Structured-concurrency context passed to every `definePlugin(tool).onElicit` generator handler.
 * Yield `ctx.render(Component, props)` as many times as needed before returning the final answer. */
export interface PluginRenderContext {
  /** Render a React component inline for this question and suspend until it calls `onRespond(value)`. */
  render<Props extends RespondingProps>(
    component: ComponentType<Props>,
    props: Omit<Props, "onRespond">,
  ): Operation<Parameters<Props["onRespond"]>[0], PluginInstruction>;
  /** Register local cleanup run when this handler exits, is cancelled, or the question settles elsewhere. */
  ensure(cleanup: () => void): Operation<void, PluginInstruction>;
  /** Read-only metadata for the active durable question. */
  readonly question: ToolPresentationQuestion;
}

/** Generator handler for one declared elicitation on a tool.
 * Return a plain value to answer with `{ ok: true, value }`, or return `decline(error)` to decline. */
export type PluginElicitHandler<E> =
  E extends EffectDefinition<infer C, unknown, unknown, infer A, infer F>
    ? (input: C, ctx: PluginRenderContext) => Operation<A | PluginDecline<F>, PluginInstruction>
    : never;

/** Single-step React component shorthand for an elicitation whose props match the effect context
 * plus `onRespond(value)`. Use a generator handler when you need multiple steps or `ctx.ensure`. */
export type PluginElicitComponent<E> =
  E extends EffectDefinition<infer C, unknown, unknown, infer A, unknown>
    ? C extends Record<string, unknown>
      ? ComponentType<C & { readonly onRespond: (value: A) => void }>
      : never
    : never;

/** Map of generator handlers or single-step React components keyed by the tool's declared elicit aliases. */
export type PluginElicitHandlers<L extends Record<string, EffectDefinition>> = {
  readonly [K in keyof L]?: PluginElicitHandler<L[K]>;
};

/** Map of single-step React component shorthands keyed by the tool's declared elicit aliases. */
export type PluginElicitComponents<L extends Record<string, EffectDefinition>> = {
  readonly [K in keyof L]?: PluginElicitComponent<L[K]>;
};

/** Discriminated lifecycle phase of one question, derived from its source facts.
 * Local submissions (`submitting`, `unconfirmed`, `declining`, `decline-unconfirmed`) are never
 * acceptance; only `accepted` and `declined` reflect an outcome the server accepted. */
export type AnsweredPhase<R, A, F> =
  /** Still waiting for an answer; nothing has been submitted locally. */
  | { readonly phase: "pending" }
  /** A local answer is in flight. */
  | { readonly phase: "submitting"; readonly value: A }
  /** A local answer's delivery is uncertain; retry the same command to confirm it. */
  | { readonly phase: "unconfirmed"; readonly value: A; readonly error?: string }
  /** A local `decline(reason)` is in flight. */
  | { readonly phase: "declining"; readonly reason: F }
  /** A local `decline(reason)`'s delivery is uncertain; retry the same command to confirm it. */
  | { readonly phase: "decline-unconfirmed"; readonly reason: F; readonly error?: string }
  /** The server accepted an answer; `value` is the schema-transformed domain result. */
  | { readonly phase: "accepted"; readonly value: R }
  /** The server accepted a domain decline (`{ ok: false, error }`). */
  | { readonly phase: "declined"; readonly error: F }
  | { readonly phase: "cancelled" }
  | { readonly phase: "failed"; readonly error?: string };

/** Props passed to a `.answered(...)` renderer for a submitted, answered, declined, or cancelled question.
 * `error` is carried by the phase: the delivery message for `unconfirmed`, `decline-unconfirmed`,
 * and `failed`, or the accepted domain failure (`F`) for `declined`. */
export type AnsweredQuestionProps<E> =
  E extends EffectDefinition<infer C, infer R, unknown, infer A, infer F>
    ? {
        readonly input: C;
        readonly state: ToolPresentationQuestion["state"];
        readonly delivery: ToolPresentationQuestion["delivery"];
        readonly submitted?: Outcome<A, F>;
        readonly outcome?: Outcome<R, F>;
        /** Chosen value when phase is `accepted` (R), `submitting` (A), or `unconfirmed` (A); undefined otherwise. */
        readonly chosen?: R | A;
        /** True only while a local answer or decline is in flight (`submitting` / `declining`). */
        readonly confirming: boolean;
      } & AnsweredPhase<R, A, F>
    : never;

/** Props passed to a `.selection(...)` renderer when a question has an accepted or in-flight value.
 * When the effect defines `resolve(context, response)`, `value` is already resolved to `R` across all phases. */
export type SelectedQuestionProps<E> =
  E extends EffectDefinition<infer C, infer R, unknown, unknown, unknown>
    ? {
        readonly input: C;
        readonly phase: "accepted" | "submitting" | "unconfirmed";
        /** Resolved domain value `R` (computed via `effect.resolve` during in-flight phases). */
        readonly value: R;
        /** True only while the local submission is actively in flight (`phase === "submitting"`). */
        readonly confirming: boolean;
        readonly error?: string;
      }
    : never;

/** Map of answered-question renderers keyed by the tool's declared elicit aliases. */
export type PluginAnsweredRenderers<L extends Record<string, EffectDefinition>> = {
  readonly [K in keyof L]?: ComponentType<AnsweredQuestionProps<L[K]>>;
};

/** Map of selection summary renderers invoked only when a question has an accepted or pending chosen value. */
export type PluginSelectionRenderers<L extends Record<string, EffectDefinition>> = {
  readonly [K in keyof L]?: ComponentType<SelectedQuestionProps<L[K]>>;
};

/** Per-tool presentation labels owned by the plugin rather than by a page wrapper. */
export interface ToolPluginCopy {
  /** Display heading for this tool card, or `false` to hide the heading. */
  readonly label?: string | false;
  readonly working?: string;
  readonly waiting?: string;
  readonly completed?: string;
}

/** Props passed to a `.result(...)` component for a completed tool invocation. */
export interface ToolResultRenderProps<R = unknown> {
  readonly value: R;
  readonly part: Extract<ToolPart, { readonly state: "completed" }>;
}

/** Diagnostic emitted when a plugin's `onElicit` generator throws, or returns `decline(error)`
 * for a question whose source does not support declines. */
export interface PluginHandlerError {
  readonly program: string;
  readonly effect: string;
  readonly questionId: string;
  readonly error: unknown;
}

/** Immutable UI plugin declared via `definePlugin(tool)`.
 * Owns no runtime, client, or answer authority. */
export interface ToolUIPlugin {
  readonly program: string;
  /** @internal */
  readonly [PLUGIN_INTERNALS]: ToolPluginInternals;
}

/** Fluent builder returned by `definePlugin(tool)`. Every stage is immutable and already a valid `ToolUIPlugin`. */
export interface ToolPluginBuilder<
  L extends Record<string, EffectDefinition>,
  R = unknown,
> extends ToolUIPlugin {
  /** Register structured-concurrency generator handlers for this tool's elicitations. */
  onElicit(handlers: PluginElicitHandlers<L>): ToolPluginBuilder<L, R>;
  /** Register single-step React components for elicitations that need only one render. */
  elicit(components: PluginElicitComponents<L>): ToolPluginBuilder<L, R>;
  /** Register summary renderers invoked only when a question has an accepted or in-flight chosen value. */
  selection(renderers: PluginSelectionRenderers<L>): ToolPluginBuilder<L, R>;
  /** Register full-lifecycle React components for submitted, answered, declined, or cancelled questions. */
  answered(renderers: PluginAnsweredRenderers<L>): ToolPluginBuilder<L, R>;
  /** Attach per-tool display labels (`label`, `working`, `waiting`, `completed`) to this plugin. */
  copy(copy: ToolPluginCopy): ToolPluginBuilder<L, R>;
  /** Register a typed renderer for the tool's completed return value. */
  result(component: ComponentType<ToolResultRenderProps<R>>): ToolPluginBuilder<L, R>;
}

export interface ToolUIProviderProps {
  /** Required when rendering store-driven ToolOutlets; omit when rendering ToolQuestion directly. */
  readonly source?: ToolPresentationSource;
  readonly plugins: readonly ToolUIPlugin[];
  /** One destination per question. Defaults to "inline". History may stay inline
   * while open controls go elsewhere. A destination has one matching outlet. */
  readonly placement?: (question: ToolPresentationQuestion) => string;
  /** Optional hook invoked when an `onElicit` generator throws or declines on a source without
   * `decline`. Defaults to `console.error`; the question shows an alert either way. */
  readonly onPluginError?: (failure: PluginHandlerError) => void;
  readonly children?: ReactNode;
}

/** Single-boundary provider wrapping `ToolUIProvider` from a `useChat` session (no second `plugins` prop). */
export interface ChatSessionProviderProps {
  readonly session: ChatSession;
  readonly placement?: (question: ToolPresentationQuestion) => string;
  readonly onPluginError?: (failure: PluginHandlerError) => void;
  readonly children?: ReactNode;
}

export interface ToolOutletProps {
  readonly placement?: string;
  /** Select an exact invocation or question ID when embedding inside a message tree. */
  readonly execution?: string;
  readonly question?: string;
}

export interface ToolQuestionProps {
  /** Render one session-bound question directly from a folded InteractionPart. */
  readonly question: ToolPresentationQuestion;
  readonly placement?: string;
}

export interface ToolResultProps {
  /** Render a completed tool part using the matching plugin's `result` component. */
  readonly part: Extract<ToolPart, { readonly state: "completed" }>;
  /** Optional fallback when no result renderer is registered for this tool. */
  readonly fallback?: (value: unknown) => ReactNode;
}

/** Configuration for `useChat`: pass `plugins` directly (contracts derived automatically) or explicit `tools`. */
export interface UseChatConfig {
  readonly endpoint: string;
  readonly plugins?: readonly ToolUIPlugin[];
  readonly tools?: readonly import("@sweatpan.ts/tools/internal").ToolInteractionContract[];
  readonly decodeEvent?: import("@sweatpan.ts/chat-client").ChatEventDecoder;
}

/** Props for the headless `<ToolPartTree>` recursive renderer. */
export interface ToolPartTreeProps {
  readonly part: ToolPart;
  readonly nested?: boolean;
  /** Render the visual container for one tool invocation. Receives pre-rendered ordered children
   * and the completed result, which is `null` unless the part completed and its plugin registered
   * a `.result(...)` renderer. */
  readonly renderTool: (props: {
    readonly part: ToolPart;
    readonly nested: boolean;
    readonly copy?: ToolPluginCopy;
    readonly children: ReactNode;
    readonly result: ReactNode;
  }) => ReactNode;
  /** Optional placement selector passed through to `<ToolQuestion>`. Defaults to `"inline"`. */
  readonly placement?: string;
}

/** Props for the headless `<ChatTranscript>` renderer. */
export interface ChatTranscriptProps {
  readonly messages: import("@sweatpan.ts/chat-client").Messages;
  readonly renderMessage: (props: {
    readonly message: import("@sweatpan.ts/chat-client").ChatMessage;
    readonly children: ReactNode;
  }) => ReactNode;
  readonly renderText: (props: {
    readonly text: string;
    readonly role: "user" | "assistant";
  }) => ReactNode;
  readonly renderTool: ToolPartTreeProps["renderTool"];
  readonly placement?: string;
}

/** Reactive session state, bound commands, registered plugins, and a ToolUIProvider-compatible source. */
export type ChatSession = HttpChatState &
  HttpChatActions & {
    readonly presentation: ToolPresentationSource;
    /** Plugins registered with `useChat({ plugins })`; consumed automatically by `<ChatSessionProvider>`. */
    readonly plugins: readonly ToolUIPlugin[];
  };
