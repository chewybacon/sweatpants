import type { z } from "zod";
import type { toolSample } from "../sampling.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation } from "@standard-durability/core";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import type { LogicalScope, ScopeInstruction } from "@sweatpan.ts/execution";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";

export type ToolSampleEffect = typeof toolSample;

/** Durable LLM sampling capability available to tool bodies that opt in via `.samples()`. */
export interface ToolSampler {
  /** Sample plain text from the host's configured model. */
  sample(request: { prompt: string }): Operation<string, CapabilityRequest>;
  /** Sample structured JSON validated against a Zod schema. */
  sample<T extends z.ZodType>(request: {
    prompt: string;
    schema: T;
  }): Operation<z.output<T>, CapabilityRequest>;
}

/** Recording helper exposed to tool bodies as `ctx.record`. */
export type ToolRecord<Y> = ReturnType<EffectCapabilities<Y>["grant"]>["record"];

/** Operations available inside a tool body. */
export interface ToolContext<
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  Y,
> {
  /** Calls declared capabilities, returning their domain Outcomes as data.
   * Rejection does not implicitly throw; the host separately grants authority. */
  readonly capabilities: { readonly [K in keyof D]: D[K]["call"] };
  /** Calls declared capabilities and unwraps the Outcome (throwing on domain failure).
   * Use `ctx.capabilities` when you want to branch on `outcome.ok`. */
  readonly call: {
    readonly [K in keyof D]: D[K] extends EffectDefinition<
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
 * A callable tool: declared input schema, capabilities and elicitations, optional result
 * schema, plus a durable generator body. Input is normalized once at admission. Declaration
 * alone grants no authority and exposes nothing.
 */
export interface ToolDefinition<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
  ResultOut = R,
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
  /** Optional browser-side result validator declared via `.result(schema)`. */
  readonly resultSchema?: StandardSchemaV1<unknown, ResultOut> | undefined;
  /** Durable generator body; yield* only `ctx` operations (use `ctx.await` or a capability for native async work). */
  readonly body: <Y>(
    input: StandardSchemaV1.InferOutput<S>,
    ctx: ToolContext<D, L, Y>,
  ) => Operation<R, CapabilityRequest | ScopeInstruction>;
}

/** Immutable builder after `.result(schema)` has been declared. */
export interface ToolBuilderWithResult<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  ResultIn,
  ResultOut,
> {
  /** Add declared capabilities without granting execution authority. Duplicate keys throw. */
  capabilities<const Next extends Record<string, EffectDefinition>>(
    definitions: Next,
  ): ToolBuilderWithResult<S, D & Next, L, ResultIn, ResultOut>;
  /** Add declared external interactions. Duplicate keys throw. */
  elicits<const Next extends Record<string, EffectDefinition>>(
    definitions: Next,
  ): ToolBuilderWithResult<S, D, L & Next, ResultIn, ResultOut>;
  /** Opt this tool into durable LLM sampling (`ctx.sample`). The host/agent installs the sampler. */
  samples(): {
    execute(
      body: <Y>(
        input: StandardSchemaV1.InferOutput<S>,
        ctx: ToolContext<D, L, Y> & ToolSampler,
      ) => Operation<ResultIn, CapabilityRequest | ScopeInstruction>,
    ): ToolDefinition<S, D & { sample: ToolSampleEffect }, L, ResultIn, ResultOut>;
  };
  /** Finish the declaration with a body returning a value accepted by the declared result schema. */
  execute(
    body: ToolDefinition<S, D, L, ResultIn, ResultOut>["body"],
  ): ToolDefinition<S, D, L, ResultIn, ResultOut>;
}

/** Immutable builder retaining schema, capability, elicitation and optional result inference. */
export interface ToolBuilder<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition> = {},
  L extends Record<string, EffectDefinition> = {},
> {
  /** Add declared capabilities without granting execution authority. Duplicate keys throw. */
  capabilities<const Next extends Record<string, EffectDefinition>>(
    definitions: Next,
  ): ToolBuilder<S, D & Next, L>;
  /** Add declared external interactions. Duplicate keys throw. */
  elicits<const Next extends Record<string, EffectDefinition>>(
    definitions: Next,
  ): ToolBuilder<S, D, L & Next>;
  /** Declare a Standard Schema used to validate completed results in browser UIs. */
  result<Out extends StandardSchemaV1>(
    schema: Out,
  ): ToolBuilderWithResult<
    S,
    D,
    L,
    StandardSchemaV1.InferInput<Out>,
    StandardSchemaV1.InferOutput<Out>
  >;
  /** Opt this tool into durable LLM sampling (`ctx.sample`). The host/agent installs the sampler. */
  samples(): {
    execute<R>(
      body: <Y>(
        input: StandardSchemaV1.InferOutput<S>,
        ctx: ToolContext<D, L, Y> & ToolSampler,
      ) => Operation<R, CapabilityRequest | ScopeInstruction>,
    ): ToolDefinition<S, D & { sample: ToolSampleEffect }, L, R>;
  };
  /** Finish the declaration, inferring the terminal result from the body. */
  execute<R>(body: ToolDefinition<S, D, L, R>["body"]): ToolDefinition<S, D, L, R>;
}
