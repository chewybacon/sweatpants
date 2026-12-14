import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Api, Operation, Outcome } from "@standard-durability/core";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import type { DecisionProvider } from "@sweatpan.ts/providers";
import type { z } from "zod";
import type { GuestPlacement } from "@sweatpan.ts/execution";
import type {
  Acceptance,
  RootAdmissionRequest,
  RootAdmissionCode,
  RootAdmissionResult,
  JournalSnapshot,
  InteractionRegistration,
  OwnedJournal,
  ResolutionGrant,
} from "@sweatpan.ts/durable";
import type { HostedResult } from "@sweatpan.ts/hosting";
import type { ToolEffects, ToolRecoveryFactory, ToolRouting, ToolSession } from "./internal.ts";

/** Detached interaction record for one declared elicitation in a tool execution.
 * Sequence is stable across acceptance; capability requests are never included. */
export type ToolInteractionRecord = {
  readonly sequence: number;
  readonly effect: string;
  readonly input: unknown;
} & (
  | { readonly state: "replied"; readonly outcome: Outcome<unknown, unknown> }
  | { readonly state: "failed"; readonly error: string }
  | { readonly state: "waiting" }
  | { readonly state: "blocked" }
  | { readonly state: "cancelled" }
);

/** Detached observation: no connection-bound history readers escape a command.
 * `interaction` carries the exact grant for the current wait; `interactionHistory` lists
 * the tool's declared elicitations in journal order. */
export type ToolHostSnapshot<R> = JournalSnapshot<R, CapabilityRequest, unknown> & {
  readonly interaction?: InteractionRegistration;
  readonly interactionHistory: readonly ToolInteractionRecord[];
};

/** Detached durable address, not proof of ownership or permission to answer. */
export interface InvocationTarget {
  readonly execution: string;
  readonly program: string;
}

export interface InvocationReply {
  readonly target?: InvocationTarget;
  readonly grant: ResolutionGrant;
  readonly outcome: Outcome<unknown, unknown>;
}

export interface InvocationInteraction {
  readonly target: InvocationTarget;
  /** Authored elicit alias on `target.program` (the `ctx.ask.<key>` name). */
  readonly key: string;
  readonly grant: ResolutionGrant;
  readonly request: CapabilityRequest;
}

export type InvocationStop = Exclude<
  HostedResult<never, CapabilityRequest>,
  { readonly state: "completed" | "cancelled" | "waiting" }
>;

export type InvocationStep<R> =
  | {
      readonly done: false;
      readonly state: "waiting";
      readonly interactions: readonly [InvocationInteraction, ...InvocationInteraction[]];
      /** Present when waiting on a child interaction rather than a direct root wait. */
      readonly stop?: {
        readonly state: "child";
        readonly childId: string;
        readonly reason: "waiting";
      };
    }
  | {
      readonly done: false;
      readonly state: "stopped";
      readonly stop: InvocationStop;
      readonly interactions: readonly InvocationInteraction[];
    }
  | { readonly done: true; readonly state: "completed"; readonly value: R }
  | {
      readonly done: true;
      readonly state: "cancelled";
      readonly reason: string;
      readonly failure?: string;
    };

export interface InvocationDriverMethods<R, Y> {
  /** Accept one exact reply (if supplied), then advance. A failed step may
   * already have committed acceptance. Bare steps neither wait for input nor take over attempts. */
  next(reply?: InvocationReply): Operation<InvocationStep<R>, Y>;
}

export type InvocationDriver<R, Y> = Api<InvocationDriverMethods<R, Y>, Y>;

/** Executable tool graph shape used by host operations. Requires an authored `body`
 * so projected `ToolContract` views are rejected at compile time. */
export interface InvocationProgram {
  readonly id: string;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly context: StandardSchemaV1;
  readonly output?: StandardSchemaV1;
  readonly elicits: Record<string, EffectDefinition>;
  readonly capabilities: Record<string, EffectDefinition>;
  readonly body: (...args: never[]) => unknown;
}

/** Caller input type accepted by an executable tool. */
export type ToolInput<T extends InvocationProgram> = StandardSchemaV1.InferInput<T["context"]>;

/** Terminal return type inferred from an executable tool's body. */
export type ToolResult<T extends InvocationProgram> = T extends {
  readonly call: (...args: never[]) => Operation<Outcome<infer R, never>, CapabilityRequest>;
}
  ? R
  : unknown;

export interface InvocationDriveOptions<I> {
  /** Initial input for admission. Omit to resume an existing execution; pass `input: undefined` when the tool's schema accepts `undefined`. */
  readonly input?: I;
  /** Admission policy applied on the driver's first `next()`. Defaults to `"create-or-resume"`. */
  readonly mode?: InvocationAdmissionMode;
}

export interface ToolHost<Y> extends Api<ToolHostMethods<Y>, Y> {
  /** Create a driver bound to the current scope; opens nothing until the first `next()`. */
  drive<T extends InvocationProgram>(
    tool: T,
    execution: string,
    options?: InvocationDriveOptions<ToolInput<T>>,
  ): Operation<InvocationDriver<ToolResult<T>, Y>, Y>;
}

export type InvocationAdmissionMode = RootAdmissionRequest["mode"];

export type InvocationResolutionCode = RootAdmissionCode;

export type InvocationResolveOptions<I> = InvocationDriveOptions<I>;

/** One command-scoped store binding for a root execution. */
export interface ToolStore<Y> {
  readonly id: string;
  resolve(request: RootAdmissionRequest): Operation<RootAdmissionResult, Y>;
  /** Results are untyped at storage; the verified program pins their type. */
  open(): OwnedJournal<unknown, CapabilityRequest, unknown, string, unknown, Y>;
}

/** Storage port for a tool host. `acquire` runs inside each command's scope and must
 * register connection cleanup there, including after partial acquisition. */
export interface ToolStorage<Y> {
  /** Request equality used by replay; must agree with the storage codec. */
  readonly matches: (actual: CapabilityRequest, accepted: CapabilityRequest) => boolean;
  acquire(execution: string, program: string): Operation<ToolStore<Y>, Y>;
}

/** Commands over any tool the caller passes. Each opens storage in its own scope. */
export type ToolHostMethods<Y> = {
  /** Accept an exact root or owned descendant reply. Target defaults to `{ execution, program: tool.id }`.
   * No session, configure or advancement. Wrap this method to observe or veto every reply. */
  respond(
    tool: InvocationProgram,
    execution: string,
    reply: InvocationReply,
  ): Operation<Acceptance<CapabilityRequest, unknown, string>, Y>;
  /** Observe registered waits across the owned tree without advancing; reads are not simultaneous. */
  interactions(
    tool: InvocationProgram,
    execution: string,
  ): Operation<readonly InvocationInteraction[], Y>;
  /** Validate supplied input and atomically resolve admission under the active policy. */
  resolve<T extends InvocationProgram>(
    tool: T,
    execution: string,
    options?: InvocationResolveOptions<ToolInput<T>>,
  ): Operation<void, Y>;
  /** Resolve supplied input, then advance. Delegates through `resolve` and `run`. */
  invoke<T extends InvocationProgram>(
    tool: T,
    execution: string,
    input: ToolInput<T>,
  ): Operation<InvocationStep<ToolResult<T>>, Y>;
  /** Advance an admitted invocation once and project the result into a step. Child and
   * yielded stops discover owned-tree waits through `interactions` after storage closes. */
  run<T extends InvocationProgram>(
    tool: T,
    execution: string,
  ): Operation<InvocationStep<ToolResult<T>>, Y>;
  /** Never acquires a Guest or runs `configure`. Returns `undefined` if no invocation exists. */
  read<T extends InvocationProgram>(
    tool: T,
    execution: string,
  ): Operation<ToolHostSnapshot<ToolResult<T>> | undefined, Y>;
};

/** Scoped capabilities available to `ToolHostOptions.configure` during `run`. */
export interface ToolRunContext<Y, Input = unknown, Result = unknown> {
  readonly tool: InvocationProgram;
  readonly journal: ToolSession<unknown, Input, Result, Y>["journal"];
  readonly effects: ToolEffects<Y>;
  readonly acquisition: ToolSession<unknown, Input, Result, Y>["acquisition"];
  readonly recovery: ToolSession<unknown, Input, Result, Y>["recovery"];
  /** Per-session Hosting API (run/child/deliveryMode/retrySafety).
   * Intercept participant replies on `ToolHost.around({ respond })`, not here. */
  readonly host: ToolSession<unknown, Input, Result, Y>["host"];
}

/** Request passed to a host's `sample` handler when a tool opts into `.samples()`. */
export interface ToolSampleRequest {
  readonly prompt: string;
  /** Present when the tool called `ctx.sample({ prompt, schema })`; omitted for plain-text sampling. */
  readonly schema?: Record<string, unknown>;
  /** Optional output token ceiling requested by the tool. */
  readonly maxTokens?: number;
}

/** Host sampler implementation for tools that declare `.samples()`. Return a string for plain-text
 * requests or a JSON value matching `request.schema` for structured requests. */
export type ToolSampleHandler<Y> = (
  request: ToolSampleRequest,
) => Operation<Outcome<z.util.JSONType, unknown>, Y>;

/** Host configuration: storage plus the effect implementations and policy applied
 * to every tool it runs. No implicit task, HTTP protocol, global resource owner,
 * authentication or background advancement. Installing a handler grants nothing:
 * each tool's declarations still gate which effects it may request. */
export interface ToolHostOptions<Y> {
  readonly name: string;
  readonly storage: ToolStorage<Y>;
  readonly routing?: ToolRouting;
  readonly simulation?: { readonly responders: readonly string[] };
  readonly placement?: GuestPlacement<Y>;
  /** Defaults to local replay. May select compatible placement and checkpoints. */
  readonly recovery?: ToolRecoveryFactory<Y>;
  /** Optional sampler for tools that declare `.samples()`. Installed before `configure` so
   * `configure` may wrap or override it. Declaring `.samples()` still gates access. */
  readonly sample?: ToolSampleHandler<Y>;
  /** Optional decision provider for tools that declare `.decides()`. Installed before `configure`
   * so `configure` may wrap or override it. Declaring `.decides()` still gates access. */
  readonly decide?: DecisionProvider<Y>;
  /** Installs effects and policy on each session during `run` (root and every invoked
   * declared child), after declared child routing is installed at `min`. `context.tool` identifies
   * the session's tool definition. Select an owned implementation via `context.effects.install`.
   * Use caller-owned contexts for transient identity. */
  configure?(context: ToolRunContext<Y>): Operation<void, Y>;
}
