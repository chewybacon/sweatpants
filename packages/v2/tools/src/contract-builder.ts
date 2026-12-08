import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation, Outcome } from "@standard-durability/core";
import { defineEffect, type CapabilityRequest, type EffectDefinition } from "@sweatpan.ts/core";
import type {
  ToolBuilder,
  ToolContext,
  ToolDefinition,
  ToolSampleEffect,
  ToolSampler,
} from "./contracts/authoring.ts";
import type { ScopeInstruction } from "@sweatpan.ts/execution";
import type { ToolContract } from "./contracts/internal.ts";
import { defineTool } from "./define-tool.ts";
import { assertUniqueElicitIds } from "./elicit-support.ts";

/** Browser-safe tool contract carrying identity, model name, parameter schema, elicitations,
 * and typed result schema — with zero server execution body or host capabilities.
 * Structurally compatible with `ToolContract` so standalone clients and `definePlugin` both accept it. */
export interface AuthoredToolContract<
  S extends StandardSchemaV1,
  L extends Record<string, EffectDefinition>,
  R,
> extends ToolContract<S, {}, L, R> {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly elicits: L;
  readonly resultSchema: StandardSchemaV1<unknown, R>;
  /** Attach server-side host capabilities before calling `.execute(body)` or `.samples().execute(body)`. */
  withCapabilities<const D extends Record<string, EffectDefinition>>(
    definitions: D,
  ): {
    samples(): {
      execute(
        body: <Y>(
          input: StandardSchemaV1.InferOutput<S>,
          ctx: ToolContext<D, L, Y> & ToolSampler,
        ) => Operation<R, CapabilityRequest | ScopeInstruction>,
      ): ToolDefinition<S, D & { sample: ToolSampleEffect }, L, R>;
    };
    execute(body: ToolDefinition<S, D, L, R>["body"]): ToolDefinition<S, D, L, R>;
  };
  /** Opt into durable LLM sampling (`ctx.sample`) when no other host capabilities are needed. */
  samples(): {
    execute(
      body: <Y>(
        input: StandardSchemaV1.InferOutput<S>,
        ctx: ToolContext<{}, L, Y> & ToolSampler,
      ) => Operation<R, CapabilityRequest | ScopeInstruction>,
    ): ToolDefinition<S, { sample: ToolSampleEffect }, L, R>;
  };
  /** Attach the server-side generator execution body directly when no host capabilities are needed. */
  execute(body: ToolDefinition<S, {}, L, R>["body"]): ToolDefinition<S, {}, L, R>;
}

/** Declare a browser-safe tool contract in a shared module so React plugins and standalone
 * clients import ONLY schemas and elicitations (never the server execution body or host capabilities). */
export function defineToolContract<
  S extends StandardSchemaV1,
  L extends Record<string, EffectDefinition> = {},
  R = unknown,
>(declaration: {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly parameters: S;
  readonly elicits?: L;
  readonly result: StandardSchemaV1<unknown, R>;
}): AuthoredToolContract<S, L, R> {
  const rawElicits = declaration.elicits ?? ({} as L);
  const elicits = Object.freeze({ ...rawElicits });
  assertUniqueElicitIds(elicits);
  const effect = defineEffect(
    { key: declaration.id, context: declaration.parameters },
    function* (): Operation<Outcome<R, never>, never> {
      throw new Error("Tool contract requires server implementation");
    },
  );
  function baseBuilder(): ToolBuilder<S, {}, L> {
    let meta = defineTool(declaration.id);
    if (declaration.name !== undefined) {
      meta = meta.named(declaration.name);
    }
    if (declaration.description !== undefined) {
      meta = meta.description(declaration.description);
    }
    return meta.parameters(declaration.parameters).elicits(elicits);
  }
  return Object.freeze({
    id: effect.id,
    name: declaration.name,
    description: declaration.description,
    context: declaration.parameters,
    call: effect.call as (
      context: StandardSchemaV1.InferInput<S>,
    ) => Operation<Outcome<R, never>, CapabilityRequest>,
    capabilities: Object.freeze({}),
    elicits,
    resultSchema: declaration.result,
    withCapabilities<const D extends Record<string, EffectDefinition>>(definitions: D) {
      return Object.freeze({
        samples() {
          return Object.freeze({
            execute(
              body: <Y>(
                input: StandardSchemaV1.InferOutput<S>,
                ctx: ToolContext<D, L, Y> & ToolSampler,
              ) => Operation<R, CapabilityRequest | ScopeInstruction>,
            ) {
              return baseBuilder().capabilities(definitions).samples().execute(body);
            },
          });
        },
        execute(body: ToolDefinition<S, D, L, R>["body"]) {
          return baseBuilder().capabilities(definitions).execute(body);
        },
      });
    },
    samples() {
      return Object.freeze({
        execute(
          body: <Y>(
            input: StandardSchemaV1.InferOutput<S>,
            ctx: ToolContext<{}, L, Y> & ToolSampler,
          ) => Operation<R, CapabilityRequest | ScopeInstruction>,
        ) {
          return baseBuilder().samples().execute(body);
        },
      });
    },
    execute(body: ToolDefinition<S, {}, L, R>["body"]) {
      return baseBuilder().execute(body);
    },
  });
}
