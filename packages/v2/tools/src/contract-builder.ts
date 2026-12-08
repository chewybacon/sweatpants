import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation, Outcome } from "@standard-durability/core";
import { defineEffect, type CapabilityRequest, type EffectDefinition } from "@sweatpan.ts/core";
import type { ToolContract } from "./contracts/internal.ts";
import { assertUniqueElicitIds } from "./elicit-support.ts";

/** Browser-safe tool contract carrying identity, model name, parameter schema, elicitations,
 * and optional result validator — with zero server execution body or host capabilities.
 * Produced directly by `defineToolContract` or emitted by `@sweatpan.ts/vite` when stripping
 * single-file `defineTool(...)` modules for client bundles. */
export interface AuthoredToolContract<
  S extends StandardSchemaV1,
  L extends Record<string, EffectDefinition>,
  R,
> extends ToolContract<S, {}, L, R> {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly elicits: L;
  readonly resultSchema?: StandardSchemaV1<unknown, R> | undefined;
}

/** Declare a browser-safe tool contract without a server body or host capabilities.
 * Prefer single-file `defineTool(...)` with `@sweatpan.ts/vite` in Vite apps; use
 * `defineToolContract` for contract-only browser modules or non-Vite builds. */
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
  readonly result?: StandardSchemaV1<unknown, R>;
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
  });
}
