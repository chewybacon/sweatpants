import type { Operation, Outcome } from "@standard-durability/core";
import type { ChatEventDecoder, ChatStreamUpdate, ChatView } from "@sweatpan.ts/chat/wire";
import type { Stream } from "@sweatpan.ts/runtime";
import type { ToolInteractionContract } from "@sweatpan.ts/tools/internal";

/** Application-defined response frames and cursors; this is not a persistent event log. */
export interface ResponseSubscriptions<Cursor, Frame, Close, Y> {
  /** Acquire in the reader scope. Cursor/source validation belongs to the installed driver. */
  subscribe(cursor: Cursor): Stream<Frame, Close, Y>;
}
/** One concrete elicitation's normalized context and authored answer. */
export interface ElicitationHandler<C, O, E, Y> {
  /** UI/automatic handling in the client scope. Transport validation and reply caching stay outside. */
  handle(context: C): Operation<Outcome<O, E>, Y>;
}

/** One application declaration associates an interaction kind with its context and reply.
 * Distributive unions preserve that association when a catalog contains many kinds. */
export interface InteractionContract {
  readonly kind: string;
  readonly context: unknown;
  readonly response: unknown;
}
/** Display context discriminated by interaction kind, without reply authority. */
export type InteractionContext<I extends InteractionContract> = I extends InteractionContract
  ? { readonly kind: I["kind"]; readonly context: I["context"] }
  : never;
/** Historical interaction state. Narrow kind and state to obtain its exact reply.
 * Replied requires a response; waiting/cancelled cannot claim one. */
export type InteractionHistory<I extends InteractionContract> = I extends InteractionContract
  ? {
      readonly type: "interaction";
      readonly id: string;
      readonly kind: I["kind"];
      readonly context: I["context"];
    } & (
      | { readonly state: "replied"; readonly response: I["response"] }
      | { readonly state: "waiting" | "cancelled"; readonly response?: never }
    )
  : never;
/** Typed reply payload. Target is application-owned routing/authority data;
 * the server must check it against the stored interaction and validate the value. */
export type InteractionReply<I extends InteractionContract, Target> = I extends InteractionContract
  ? { readonly kind: I["kind"]; readonly target: Target; readonly value: I["response"] }
  : never;

/** Portable presentation model. Order is causal placement among siblings,
 * never a wall clock or a global ordering of concurrent execution updates. */
export type ConversationPart<I extends InteractionContract, Result = string> =
  | { readonly type: "text"; readonly id: string; readonly text: string }
  | {
      readonly type: "message";
      readonly id: string;
      readonly role: "user" | "assistant";
      readonly parts: readonly ConversationPart<I, Result>[];
    }
  | {
      readonly type: "tool-call";
      readonly id: string;
      readonly callId: string;
      readonly name: string;
      readonly state: "pending" | "running" | "completed" | "cancelled";
      readonly output?: Result;
      readonly parts: readonly ConversationPart<I, Result>[];
    }
  | InteractionHistory<I>;

type Placed<P> = P extends unknown
  ? Omit<P, "parts"> & { readonly parentId: string | null; readonly order: number }
  : never;
/** Flat placement record; application payload correlation survives materialization. */
export type ConversationNode<I extends InteractionContract, Result = string> = Placed<
  ConversationPart<I, Result>
>;

/** A snapshot of observation state, independent of execution status inside V.
 * The wrapper is frozen; the transport supplies readonly application view data. */
export interface ChatViewSnapshot<V> {
  readonly view: V | undefined;
  readonly status: "idle" | "loading" | "ready" | "error" | "closed";
  readonly error: unknown;
}
/** External-store subscription boundary shared by frontend bindings. */
export interface ChatViewSource<V> {
  /** Stable reference until the next published observation-state change. */
  getSnapshot(): ChatViewSnapshot<V>;
  /** Subscribe without starting work. Listener must not throw; unsubscribe affects
   * only this observer and is safe to call more than once. */
  subscribe(listener: () => void): () => void;
}
/** Application-authorized transport. Neither method implies execution advancement. */
export interface ChatViewTransport<V, Command, Receipt> {
  /** Fetch a complete readonly public view. Projection, validation and reconnect
   * mechanics belong to this implementation; no raw journal decoding is inferred. */
  observe(): Promise<V>;
  /** Submit an application-typed reply command; resolve only with its server receipt.
   * A rejection may be an unconfirmed delivery, not proof of non-acceptance. */
  respond(command: Command): Promise<Receipt>;
}
/** Construction does not observe or create background work. */
export interface ChatClientOptions<V, Command, Receipt> {
  readonly transport: ChatViewTransport<V, Command, Receipt>;
}
/** Caller-owned observable client. Bindings subscribe without acquiring ownership. */
export interface ChatClient<V, Command, Receipt> extends ChatViewSource<V> {
  /** Replace the view from a finite observation. Latest-started refresh wins;
   * obsolete success/failure returns the current view. Current failure retains
   * the old view, publishes error state and rejects. Close discards late results. */
  refresh(): Promise<V | undefined>;
  /** Forward a reply command without optimistic history mutation or automatic refresh/retry. */
  respond(command: Command): Promise<Receipt>;
  /** Idempotently publish closed state and release subscribers. Does not close the
   * transport, cancel submitted commands, or stop independently owned server work.
   * Further refresh/respond/subscribe calls fail. */
  close(): void;
}

/** Transport-independent, schema-decoded view of one tool interaction.
 * Reply callbacks belong to the producing session, never to a React mount.
 * Sources must maintain these relationships:
 * - outcome is present exactly when state is replied (including domain declines).
 * - submitted is present exactly when delivery is not idle, in original input form.
 * - canRespond implies waiting state and idle delivery; the converse is not required.
 * Terminal observation can coexist with in-flight or unconfirmed delivery.
 * A domain decline is a replied error Outcome; failed denotes delivery failure. */
export interface ToolInteractionView {
  readonly id: string;
  readonly execution: string;
  readonly program: string;
  readonly effect: string;
  readonly input: unknown;
  /** Durable interaction state. Waiting includes blocked work and does not imply locally answerable. */
  readonly state: "waiting" | "replied" | "cancelled" | "failed";
  /** Local reply delivery state. Idle makes no claim about acceptance. */
  readonly delivery: "idle" | "sending" | "unconfirmed";
  /** True when the session currently permits submitting a reply. Advisory; controls stay mounted
   * when false and the command still validates authority. */
  readonly canRespond: boolean;
  /** Original submitted reply while delivery is sending or unconfirmed. */
  readonly submitted?: Outcome<unknown, unknown>;
  /** Server-accepted outcome (schema-transformed value on ok: true, or domain decline on ok: false). */
  readonly outcome?: Outcome<unknown, unknown>;
  /** Delivery error message when unconfirmed or failed. */
  readonly error?: string;
  /** Revalidate the owning session at call time; stale/disallowed calls are inert.
   * Resolution means the local attempt settled, not acceptance. Observe outcome for
   * acceptance and delivery/error for uncertainty; rejection alone proves no rollback. */
  respond(value: unknown): Promise<void>;
  /** Absent when this source does not support domain declines. Same call rules as respond. */
  decline?(error: unknown): Promise<void>;
  /** Resend the exact retained reply. Present only while delivery is unconfirmed. */
  readonly retry?: () => Promise<void>;
  /** Read durable state without clearing the retained reply. Present only while delivery is unconfirmed. */
  readonly check?: () => Promise<void>;
}
/** getSnapshot returns the same immutable snapshot until it changes. Publish the new
 * snapshot before notifying subscribers; unsubscribe stops future notifications.
 * An immutable source may have a no-op subscription if its owner replaces the source
 * object when data changes (and propagates that replacement to consumers). */
export interface ToolInteractionSource {
  getSnapshot(): readonly ToolInteractionView[];
  subscribe(notify: () => void): () => void;
}

/** One text part in a user or assistant message. */
export type TextPart = { readonly type: "text"; readonly text: string };

/** Model-called or owned-child tool invocation identity. */
export type Invocation =
  | { readonly kind: "model"; readonly callId: string }
  | { readonly kind: "owned"; readonly execution: string };

/** Discriminated tool execution state; only completed carries a raw result. */
export type ToolState =
  | { readonly state: "pending" }
  | { readonly state: "running" }
  | { readonly state: "completed"; readonly result: unknown }
  | { readonly state: "cancelled" };

/** One session-bound interaction nested inside its owning tool. */
export type InteractionPart = {
  readonly type: "interaction";
  readonly interaction: ToolInteractionView;
};

/** One ordered child of a tool invocation. */
export type ToolChild = ToolPart | InteractionPart;

/** Derived presentation phase of a tool invocation. */
export type ToolPartPhase = "starting" | "running" | "awaiting-input" | "completed" | "cancelled";

/** One tool invocation with ordered nested children and discriminated state. */
export type ToolPart = {
  readonly type: "tool";
  /** Stable key derived from model callId or owned child execution ID. */
  readonly id: string;
  readonly name: string;
  /** Durable program ID once admitted as an execution; omitted while still pending model dispatch. */
  readonly program?: string;
  readonly invocation: Invocation;
  readonly parts: readonly ToolChild[];
  /** Derived presentation phase so renderers never infer "starting" from empty children + negative checks. */
  readonly phase: ToolPartPhase;
} & ToolState;

/** One ordered part of an assistant message. */
export type AssistantPart = TextPart | ToolPart;

/** One folded user or assistant message ready for rendering. */
export type ChatMessage =
  | { readonly id: string; readonly role: "user"; readonly parts: readonly TextPart[] }
  | { readonly id: string; readonly role: "assistant"; readonly parts: readonly AssistantPart[] };

/** Readonly ordered transcript exposed by headless sessions and React bindings. */
export type Messages = readonly ChatMessage[];

export type { ChatEventDecoder, ChatStreamUpdate };

/** Browser transport configuration. Tool declarations supply interaction context schemas. */
export interface HttpChatClientConfig {
  /** Override the native event decoder for a custom endpoint. */
  readonly decodeEvent?: ChatEventDecoder;
  readonly endpoint: string;
  readonly tools: readonly ToolInteractionContract[];
}
/** Minimal session persistence boundary; storage failures prevent command delivery. */
export interface HttpChatStorage {
  /** Read a retained session, or null when absent. */
  getItem(key: string): string | null;
  /** Persist a session before sending a mutation. */
  setItem(key: string, value: string): void;
}
/** Explicit browser services; inject these for non-browser transports. */
export interface HttpChatEnvironment {
  readonly fetch: typeof globalThis.fetch;
  readonly storage: HttpChatStorage;
}

/** Total discriminated phase of a browser chat session.
 * `sending` covers an actively delivering command; `unconfirmed` appears only when a retained
 * command is not being delivered (lost confirmation or page reload); `unavailable` covers a
 * failed initial load or thread switch where no server view has been observed yet. */
export type ChatPhase =
  | { readonly kind: "loading" }
  | { readonly kind: "idle" }
  | { readonly kind: "sending" }
  | { readonly kind: "running" }
  | { readonly kind: "waiting" }
  | {
      readonly kind: "unavailable";
      /** Retry loading durable state for the current thread. */
      readonly retry: () => Promise<void>;
    }
  | {
      readonly kind: "unconfirmed";
      /** Resend the exact retained command body. */
      readonly retry: () => Promise<void>;
      /** Read durable state without clearing the retained command. */
      readonly check: () => Promise<void>;
    }
  | {
      readonly kind: "paused";
      /** Explicitly continue the latest turn. */
      readonly resume: () => Promise<void>;
    };

/** One saved conversation thread. */
export interface ChatThreadSummary {
  readonly id: string;
  readonly title: string;
}

/** Immutable external-store snapshot of a browser chat session. */
export interface HttpChatState {
  readonly phase: ChatPhase;
  readonly messages: Messages;
  readonly error: string | undefined;
  readonly threads: readonly ChatThreadSummary[];
  readonly current: string | undefined;
  /** True while a request (command or read) is in flight. */
  readonly busy: boolean;
  /** Last observed raw wire view. */
  readonly view: ChatView | undefined;
}

/** Explicit actions; retries are never triggered by mounting or refreshing. */
export interface HttpChatActions {
  /** Send a new prompt when no command is retained and the predecessor completed. */
  send(this: void, prompt: string): Promise<void>;
  /** Start and select a fresh thread. Inert while busy. */
  createThread(this: void): Promise<void>;
  /** Select an existing saved thread by ID. Inert while busy. */
  selectThread(this: void, thread: string): Promise<void>;
  /** Resend the exact retained body; inert when nothing is retained. */
  retry(this: void): Promise<void>;
  /** Explicitly continue the latest turn. */
  resume(this: void): Promise<void>;
  /** Read durable state without clearing an unconfirmed command. */
  refresh(this: void): Promise<void>;
}
/** Caller-owned client. Construction performs no I/O; disconnect aborts observation. */
export interface HttpChatClient extends HttpChatActions {
  /** Stable snapshot until a state change is published. */
  getSnapshot(this: void): HttpChatState;
  /** Subscribe without connecting. */
  subscribe(this: void, notify: () => void): () => void;
  /** Flat source of every session-bound interaction in the selected thread. */
  readonly interactions: ToolInteractionSource;
  /** Restore session and read the active thread. Repeated connects are inert. */
  connect(this: void): Promise<void>;
  /** Abort current transport and ignore late responses; retained commands survive. */
  disconnect(this: void): void;
}
