import type { z } from "zod";
import type { toolSample } from "../sampling.ts";
import type { toolDecision } from "../decision.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation } from "@standard-durability/core";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import type { LogicalScope, ScopeInstruction } from "@sweatpan.ts/execution";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type {
  DecisionAnswerFor,
  DecisionQuestion,
  DecisionRequest,
  DecisionResult,
} from "@sweatpan.ts/providers";

export type ToolSampleEffect = typeof toolSample;
export type ToolDecisionEffect = typeof toolDecision;

/** Durable LLM sampling capability available to tool bodies that opt in via `.samples()`. */
export interface ToolSampler {
  /** Sample plain text from the host's configured model. */
  sample(request: { prompt: string; maxTokens?: number }): Operation<string, CapabilityRequest>;
  /** Sample structured JSON validated against a Zod schema. */
  sample<T extends z.ZodType>(request: {
    prompt: string;
    schema: T;
    maxTokens?: number;
  }): Operation<z.output<T>, CapabilityRequest>;
}

/** Durable structured classifier capability available to tool bodies that opt in via `.decides()`. */
export interface ToolDecider {
  /** Classify `input` against a `choice`, `score`, or `bool` question using the host's decision provider.
   * Results (including typed `refusal` answers when a provider supplies them) are journaled.
   * A provider failure marked `settled: true` is journaled too, then thrown as a
   * catchable `DecisionError` with any reported source/usage. Catching it is deterministic
   * and replay never repeats the call. Unsettled errors remain delivery failures and
   * leave the attempt occupied, regardless of their source/usage metadata. */
  decide<const Q extends DecisionQuestion>(
    request: DecisionRequest<Q>,
  ): Operation<DecisionResult<DecisionAnswerFor<Q>>, CapabilityRequest>;
}

/** Recording helper exposed to tool bodies as `ctx.record`. */
export type ToolRecord<Y> = ReturnType<EffectCapabilities<Y>["grant"]>["record"];

/** Exclude built-in framework effects (`sample`, `decide`) that have dedicated typed `ctx` methods.
 * Match by exact `id` literal rather than structural `EffectDefinition` assignability, since
 * `EffectDefinition` is invariant/widened when `toolDecision` or user effects share `unknown` slots. */
type IsBuiltInEffect<E> = [E] extends [ToolSampleEffect]
  ? [ToolSampleEffect] extends [E]
    ? true
    : false
  : [E] extends [ToolDecisionEffect]
    ? [ToolDecisionEffect] extends [E]
      ? true
      : false
    : false;

type UserCapabilities<D extends Record<string, EffectDefinition>> = {
  readonly [K in keyof D as IsBuiltInEffect<D[K]> extends true ? never : K]: D[K];
};

/** Operations available inside a tool body. */
export interface ToolContext<
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  Y,
> {
  /** Calls declared capabilities, returning their domain Outcomes as data.
   * Rejection does not implicitly throw; the host separately grants authority. */
  readonly capabilities: {
    readonly [K in keyof UserCapabilities<D>]: UserCapabilities<D>[K]["call"];
  };
  /** Calls declared capabilities and unwraps the Outcome (throwing on domain failure).
   * Use `ctx.capabilities` when you want to branch on `outcome.ok`. */
  readonly call: {
    readonly [K in keyof UserCapabilities<D>]: UserCapabilities<D>[K] extends EffectDefinition<
      unknown,
      infer R,
      infer I,
      unknown,
      unknown
    >
      ? (context: I) => Operation<R, CapabilityRequest>
      : never;
  };
  /** Requests declared elicitations and unwraps the Outcome (throwing on decline).
   * Use `ctx.elicit` when you want to branch on `outcome.ok`. */
  readonly ask: {
    readonly [K in keyof L]: L[K] extends EffectDefinition<
      unknown,
      infer R,
      infer I,
      unknown,
      unknown
    >
      ? (context: I) => Operation<R, CapabilityRequest>
      : never;
  };
  /** Logical scope owning the body's registered cleanup and critical regions. */
  readonly scope: LogicalScope;
  /** Record a side effect's result so replays return it without re-running. Omitted keys match by call order. */
  readonly record: ToolRecord<Y>;
  /**
   * Execute a Promise factory through the existing recording grant. Accepted values
   * replay without executing the factory. Rejection remains a delivery error and
   * leaves the attempt unsettled. Unrecorded Promise execution is not supported.
   */
  await<T>(
    start: (signal: AbortSignal) => PromiseLike<T>,
    options: { readonly record: { readonly key?: string } },
  ): Operation<T, CapabilityRequest>;
  /** Request a declared external interaction, preserving its input and Outcome types.
   * Domain rejection is data for authored control flow, not a delivery failure. */
  elicit<K extends keyof L>(key: K, ...args: Parameters<L[K]["call"]>): ReturnType<L[K]["call"]>;
}

/**
 * A callable tool: declared input schema, capabilities and elicitations, plus a durable
 * generator body. Input is normalized once at admission. Result inference is compile-time
 * only, not runtime validation. Declaration alone grants no authority and exposes nothing.
 */
export interface ToolDefinition<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
> extends EffectDefinition<
  StandardSchemaV1.InferOutput<S>,
  R,
  StandardSchemaV1.InferInput<S>,
  R,
  never
> {
  /** Optional default model-facing tool name (independent of the versioned durable `id`). */
  readonly name?: string | undefined;
  /** Model-facing text; declaration alone does not expose the tool. */
  readonly description?: string | undefined;
  /** Original parameter schema, retained for admission and contract inspection. */
  readonly context: S;
  /** Capability declarations available to the body; implementations remain host-owned. */
  readonly capabilities: D;
  /** External interactions, represented by the same effect primitive. */
  readonly elicits: L;
  /** Durable generator body; yield* only `ctx` operations (use `ctx.await` or a capability for native async work). */
  readonly body: <Y>(
    input: StandardSchemaV1.InferOutput<S>,
    ctx: ToolContext<D, L, Y>,
  ) => Operation<R, CapabilityRequest | ScopeInstruction>;
}

/**
 * Immutable builder retaining schema, capability, elicitation, sampling, and decision inference.
 * `.capabilities()`, `.elicits()`, `.samples()`, and `.decides()` compose in any order before `.execute()`.
 */
export interface ToolBuilder<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition> = {},
  L extends Record<string, EffectDefinition> = {},
  Sampled extends boolean = false,
  Decided extends boolean = false,
> {
  /** Add declared capabilities without granting execution authority. Duplicate keys throw. */
  capabilities<const Next extends Record<string, EffectDefinition>>(
    definitions: Next,
  ): ToolBuilder<S, D & Next, L, Sampled, Decided>;
  /** Add declared external interactions. Duplicate keys throw. */
  elicits<const Next extends Record<string, EffectDefinition>>(
    definitions: Next,
  ): ToolBuilder<S, D, L & Next, Sampled, Decided>;
  /** Opt this tool into durable LLM sampling (`ctx.sample`). The host/agent installs the sampler. */
  samples: Sampled extends true
    ? never
    : () => ToolBuilder<S, D & { sample: ToolSampleEffect }, L, true, Decided>;
  /** Opt this tool into durable structured model decisions (`ctx.decide`). The host/agent installs the decision provider. */
  decides: Decided extends true
    ? never
    : () => ToolBuilder<S, D & { decide: ToolDecisionEffect }, L, Sampled, true>;
  /** Finish the declaration, inferring the terminal result from the body. */
  execute<R>(
    body: <Y>(
      input: StandardSchemaV1.InferOutput<S>,
      ctx: ToolContext<D, L, Y> &
        (Sampled extends true ? ToolSampler : unknown) &
        (Decided extends true ? ToolDecider : unknown),
    ) => Operation<R, CapabilityRequest | ScopeInstruction>,
  ): ToolDefinition<S, D, L, R>;
}
