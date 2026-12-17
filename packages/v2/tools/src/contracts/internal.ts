import type { createResourceHandler } from "@sweatpan.ts/hosting/program";
import type { ReplyAcceptance, ReplyPort, ResourceJournal } from "@sweatpan.ts/durable/program";
import type { InvocationProgram } from "./host.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Api, Operation, Outcome } from "@standard-durability/core";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import type { GuestPlacement, GuestWork, Guest } from "@sweatpan.ts/execution";
import type {
  OwnedJournal,
  Recovery,
  OwnedChild,
  ChildLink,
  JournalReader,
  PendingRequest,
  ResolutionGrant,
  RootCancellation,
} from "@sweatpan.ts/durable";
import type {
  EffectCapabilities,
  EffectGrant,
  ChildHostingResult,
  HostedResult,
  Hosting,
} from "@sweatpan.ts/hosting";

/**
 * Typed local view of an authored tool without its body or default implementations.
 * Schemas and domain call builders are retained by reference, not serialized or
 * deep-frozen. This is neither a browser import boundary nor an authority grant.
 * Inferred results are compile-time information, not a runtime result validator.
 */
export interface ToolContract<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
  E = never,
> extends EffectDefinition<
  StandardSchemaV1.InferOutput<S>,
  R,
  StandardSchemaV1.InferInput<S>,
  R,
  E
> {
  readonly context: S;
  /** Public effect surfaces; aliases and exact call/schema types are preserved. */
  readonly capabilities: { readonly [K in keyof D]: Pick<D[K], keyof EffectDefinition> };
  /** Declared interactions; no default handler or tool body is exposed. */
  readonly elicits: { readonly [K in keyof L]: Pick<L[K], keyof EffectDefinition> };
}

/** Optional automatic handlers keyed by a tool's declared elicits. Omitted keys park for a participant. */
export type ElicitHandlers<L extends Record<string, EffectDefinition>, Y> = {
  readonly [K in keyof L]?: L[K] extends EffectDefinition<
    infer C,
    infer _R,
    infer _I,
    infer O,
    infer E
  >
    ? (context: C) => Operation<Outcome<O, E>, Y>
    : never;
};

/** Scoped native acquisition and its host-facing delivery facade. */
export interface ToolAcquisition<I, R, Y> extends Api<
  {
    /**
     * Acquire one Guest in its owning scope from already-admitted input. No schema
     * parsing or journal writes occur. Default acquisition grants declared effects
     * and local recording; scope exit releases recording bindings. Acquire once per
     * incarnation in a separate owning scope. Native recording requires retention.
     */
    acquire(input: I): Operation<Guest<R, CapabilityRequest, Y>, Y>;
  },
  Y
> {
  /** Admit through the current incarnation's grant, before owned-child routing. */
  readonly admission: EffectGrant<Record<string, EffectDefinition>, Y>["admission"];
  /** Deliver through the current incarnation; handlers are installed separately. */
  local(resources: ResourceJournal<Y>): ReturnType<typeof createResourceHandler<Y>>;
  handle(request: CapabilityRequest): Operation<Outcome<unknown, string>, Y>;
}

/** Submission policy for one bound tool and journal. Recovery never calls this API. */
export interface ToolAdmission<I, O, Y> {
  /** Each submission may run policy/validation, including duplicates. No exactly-once quota promise. */
  admit(input: I): Operation<O, Y>;
}

/** Server policy. Revisions attest behavior, including captured configuration. */
export interface ToolRouting {
  readonly fallback: "authored" | "none";
  readonly revision: string;
}

export interface OwnedBinding<Y> {
  readonly kind: "owned";
  readonly revision: string;
  readonly placement?: GuestPlacement<Y>;
}

type Ordinary = { readonly body?: never } | { readonly capabilities?: never };

/** The ordinary overloads exclude authored definitions even when their result
 * would otherwise satisfy a handler's signature. */
export interface ToolEffects<Y> extends Omit<EffectCapabilities<Y>, "install" | "provide"> {
  provide<C, R, I, O, E>(
    definition: EffectDefinition<C, R, I, O, E> & Ordinary,
    handler: (context: NoInfer<C>) => NoInfer<O>,
  ): Operation<void, Y>;
  install(
    definition: EffectDefinition & InvocationProgram,
    binding: OwnedBinding<Y>,
  ): Operation<void, Y>;
  install<C, R, I, O, E>(
    definition: EffectDefinition<C, R, I, O, E> &
      Ordinary & {
        readonly implementation: (context: C) => Operation<Outcome<O, E>, Y>;
      },
  ): Operation<void, Y>;
  install<C, R, I, O, E>(
    definition: EffectDefinition<C, R, I, O, E> & Ordinary,
    handler: (context: NoInfer<C>) => Operation<Outcome<NoInfer<O>, NoInfer<E>>, Y>,
  ): Operation<void, Y>;
}

/** One named-tool route installed on the existing Hosting.child operation. */
export interface ToolRoute<S extends StandardSchemaV1, R, Y, ParentError = string> {
  readonly tool: {
    readonly id: string;
    readonly context: S;
    readonly callResult?: "value" | "outcome";
  };
  /** Resolve only after grant admission and before input normalization. */
  select?(
    pending: PendingRequest<CapabilityRequest>,
    existing?: ChildLink,
  ): Operation<
    {
      binding?: string;
      placement?: GuestPlacement<Y>;
    },
    Y
  >;
  /** Drive this child and return childHostingResult(result), preserving yields and blocking reasons. */
  run(
    child: OwnedChild<R, CapabilityRequest, unknown, string, unknown, Y>,
    placement?: GuestPlacement<Y>,
  ): Operation<ChildHostingResult, Y>;
  /** Pure synchronous parent projection; default wraps the child's result as authored success. */
  readonly outcome?: (value: R) => Outcome<unknown, ParentError>;
}

/** Connection-bound ingress for one persisted tool execution, independent of a live Guest. */
export interface ToolExecution<Tool, Y> {
  readonly execution: string;
  /** Original server definition selected by persisted program identity, not client input. */
  readonly tool: Tool;
  readonly responses: ReplyPort<Y>;
}

/** Trusted application wiring for resolving an existing direct tool child. */
export interface ToolExecutionResolution<Tool extends { readonly id: string }, Y> {
  /** Already-authorized parent; only its persisted direct children are reachable. */
  readonly owner: Pick<
    JournalReader<unknown, unknown, unknown, unknown, unknown, Y>,
    "id" | "openChild"
  >;
  /** Original compatible definitions. Matching IDs cannot prove code/version compatibility. */
  readonly programs: ReadonlyMap<string, Tool>;
  /**
   * Open the existing child's ingress on this same owner's connection, using the
   * verified program's response contract. Called only after ownership/catalog checks.
   * OwnedJournal.openChildInteractions supplies this without result projections.
   * Must not acquire a Guest, deliver effects or create a replacement execution.
   * Rebuild after connection close.
   */
  bind(
    execution: string,
    program: string,
  ): Operation<
    {
      readonly link: ChildLink;
      readonly journal: {
        readonly id: string;
        readonly responses: ReplyPort<Y>;
      };
    },
    Y
  >;
}

/** Authored-tool discovery metadata; original or projected declarations are accepted.
 * Schemas remain trusted local objects. No executable body or response handler is needed.
 */
export interface ToolInteractionContract {
  readonly id: string;
  readonly elicits: Readonly<Record<string, Pick<EffectDefinition, "id" | "context" | "response">>>;
}

/** One observed, registered question. Not a lease, wire envelope or whole-tree status. */
export interface ToolInteraction {
  readonly context: unknown;
  readonly blocking: boolean;
  readonly execution: string;
  readonly program: string;
  readonly parent: { readonly execution: string; readonly requestId: string } | undefined;
  readonly revision: number;
  readonly grant: ResolutionGrant;
  /** Authored elicit alias on `program` (the `ctx.elicit.<key>` name). */
  readonly key: string;
  /** Matching declaration retained by reference; use original definitions for answer grants. */
  readonly declaration: ToolInteractionContract["elicits"][string];
  /** Unparsed request input. Program lookup does not establish a static payload type. */
  readonly input: unknown;
  readonly scope: PendingRequest<unknown>["scope"];
  /** Local journal control facts; does not aggregate ancestor cancellation. */
  readonly cancellation: RootCancellation<unknown> | undefined;
  readonly cancellationRequested: RootCancellation<unknown> | undefined;
}

/** Placement/recovery policy. Preserve the supplied program, admitted acquisition
 * and request equality; own every acquired Guest in the invoking scope. */
export interface ToolRecoveryFactory<Y> {
  <R>(options: {
    readonly name: string;
    readonly program: string;
    readonly acquire: GuestWork<R, CapabilityRequest, Y, unknown, string>;
    readonly matches: (actual: CapabilityRequest, accepted: CapabilityRequest) => boolean;
  }): Recovery<R, CapabilityRequest, Y, unknown, string, unknown>;
}

/** Exact capability instances used by a bound tool. Installation is scoped, not
 * serialized to a worker. Recovery/placement must establish remote bindings explicitly. */
export interface ToolSession<I, O, R, Y> {
  readonly journal: OwnedJournal<R, CapabilityRequest, unknown, string, unknown, Y>;
  readonly admission: Api<ToolAdmission<I, O, Y>, Y>;
  readonly effects: EffectCapabilities<Y>;
  readonly acquisition: ToolAcquisition<O, R, Y>;
  readonly recovery: Recovery<R, CapabilityRequest, Y, unknown, string, unknown>;
  readonly host: Hosting<R, CapabilityRequest, unknown, string, Y>;
  /** Validate/pin input, then run. Identical normalized admission is idempotent. */
  start(input: I): Operation<HostedResult<R, CapabilityRequest>, Y>;
  read(): ReturnType<OwnedJournal<R, CapabilityRequest, unknown, string, unknown, Y>["read"]>;
  /** Recover using persisted normalized input. Owns a fresh child scope per run. */
  run(): Operation<HostedResult<R, CapabilityRequest>, Y>;
  /** Validate and accept only; advancing after acceptance is an explicit caller choice. */
  respond(
    grant: ResolutionGrant,
    outcome: Outcome<unknown, unknown>,
  ): Operation<ReplyAcceptance, Y>;
}

export interface ToolSessionOptions<I, O, R, Y> {
  readonly placement?: GuestPlacement<Y>;
  /** Verified parent-owned link supplies normalized child input. Root start is unavailable. */
  readonly child?: ChildLink;
  /** Lower-precedence provider scope. Application drivers can override these. */
  defaults?(effects: EffectCapabilities<Y>): Operation<void, Y>;
  /** Installed after required wiring, once per command in its owned scope. */
  configure?(session: ToolSession<I, O, R, Y>): Operation<void, Y>;
  readonly journal: OwnedJournal<R, CapabilityRequest, unknown, string, unknown, Y>;
  readonly matches: (actual: CapabilityRequest, accepted: CapabilityRequest) => boolean;
  /** Defaults to local replay. May select compatible placement and checkpoints. */
  readonly recovery?: ToolRecoveryFactory<Y>;
}
