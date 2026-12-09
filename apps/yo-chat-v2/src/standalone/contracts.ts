import type { Outcome } from "@standard-durability/core";
import type { ToolPart } from "@sweatpan.ts/chat-client";
import type { ResolutionGrant } from "@sweatpan.ts/durable";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { InvocationTarget, ToolInteractionRecord } from "@sweatpan.ts/tools";
// Application-local JSON profile and delivery policy for the standalone example.
/** One registered wait in the invocation tree. `target` addresses the root or an owned child. */
export interface StandaloneWait {
  readonly target: InvocationTarget;
  readonly effect: string;
  readonly input: unknown;
  readonly grant: ResolutionGrant;
}
/** JSON HTTP profile for one root tool. Domain payloads must be JSON-compatible. */
export type StandaloneView<R = unknown> = {
  readonly version: "tool-http/2";
  /** The root tool's declared elicitations only, as projected by the tool host. */
  readonly questions: readonly ToolInteractionRecord[];
  readonly execution: string;
  readonly program: string;
} & (
  | { readonly status: "running" }
  | {
      readonly status: "waiting";
      /** Non-empty pending waits across the root and owned child tree; parallel children may wait together. */
      readonly waiting: readonly StandaloneWait[];
    }
  | { readonly status: "completed"; readonly value: R }
  | { readonly status: "cancelled"; readonly reason: string }
);

export interface StandaloneAnswer {
  /** Omit for root waits; copy from the answered wait to reply to an owned child. */
  readonly target?: InvocationTarget;
  readonly grant: ResolutionGrant;
  readonly outcome: Outcome<unknown, unknown>;
}

/** Adapter context is structural and works directly with Start's server handlers. */
export interface StandaloneHttpContext {
  readonly request: Request;
  readonly params: { readonly execution: string };
}

export interface StandaloneClientOptions {
  readonly endpoint: string;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Selected at connect, so constructing a client is safe during SSR. */
  readonly storage?: () => Pick<Storage, "getItem" | "setItem">;
  readonly storageKey?: string;
}
export interface StandaloneSnapshot<R> {
  readonly loaded: boolean;
  readonly busy: boolean;
  readonly execution?: string;
  readonly pending: boolean;
  readonly view?: StandaloneView<R>;
  readonly error?: string;
  /** Root execution and its interactions folded for `<ToolView>`; undefined until observed. */
  readonly part?: ToolPart;
}
export type StandaloneInteraction<E> =
  E extends EffectDefinition<infer C, unknown, unknown, infer A, unknown>
    ? { readonly input: C; respond(value: A): Promise<void> }
    : never;
