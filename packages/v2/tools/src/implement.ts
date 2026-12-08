import type { Operation, Outcome } from "@standard-durability/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type { ToolDefinition, ToolSampleEffect } from "./contracts/authoring.ts";
import { isAuthoredTool } from "./define-tool.ts";
import { toolSample } from "./sampling.ts";

/** Exhaustive capability map for a tool's custom host capabilities.
 * Authored child tools and built-in `sample` are host-provided and omitted here. */
export type ToolCapabilityHandlers<D extends Record<string, EffectDefinition>, Context, Y> = {
  readonly [K in keyof D as D[K] extends ToolDefinition<any, any, any, any> | ToolSampleEffect
    ? never
    : K]: D[K] extends EffectDefinition<infer C, unknown, unknown, infer O, infer E>
    ? (input: C, context: Context) => O | Operation<Outcome<O, E>, Y>
    : never;
};

/** Synchronous-only capability map: works under any runtime without `<Y>` annotations. */
export type SyncToolCapabilityHandlers<D extends Record<string, EffectDefinition>> = {
  readonly [K in keyof D as D[K] extends ToolDefinition<any, any, any, any> | ToolSampleEffect
    ? never
    : K]: D[K] extends EffectDefinition<infer C, unknown, unknown, infer O, unknown>
    ? (input: C) => O
    : never;
};

function isOperation<T, Y>(value: unknown): value is Operation<T, Y> {
  return (
    value !== null &&
    typeof value === "object" &&
    Symbol.iterator in value &&
    typeof (value as Operation<T, Y>)[Symbol.iterator] === "function" &&
    !Array.isArray(value) &&
    !(value instanceof Map) &&
    !(value instanceof Set)
  );
}

/** Exhaustively implement every host capability declared on an authored tool.
 * Missing a capability is a compile-time error. Synchronous handlers work under
 * every runtime without `<Y>`; Operation handlers inherit the runtime yield type. */
export function implementTool<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
>(
  tool: ToolDefinition<S, D, L, R>,
  handlers: SyncToolCapabilityHandlers<D>,
): <Y>(context: { readonly effects: EffectCapabilities<Y> }) => Operation<void, Y>;
export function implementTool<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
  Context extends { readonly effects: EffectCapabilities<Y> },
  Y,
>(
  tool: ToolDefinition<S, D, L, R>,
  handlers: ToolCapabilityHandlers<D, Context, Y>,
): (context: Context) => Operation<void, Y>;
export function implementTool<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
  Context extends { readonly effects: EffectCapabilities<Y> },
  Y,
>(
  tool: ToolDefinition<S, D, L, R>,
  handlers: ToolCapabilityHandlers<D, Context, Y>,
): (context: Context) => Operation<void, Y> {
  const entries = Object.entries(tool.capabilities).filter(
    ([, effect]) => !isAuthoredTool(effect) && effect !== toolSample,
  );
  for (const [key] of entries) {
    if (typeof (handlers as Record<string, unknown>)[key] !== "function") {
      throw new Error(`Missing capability implementation for ${tool.id}.${key}`);
    }
  }
  return function* (context: Context) {
    for (const [key, effect] of entries) {
      const handler = (handlers as Record<string, (input: unknown, ctx: Context) => unknown>)[key]!;
      yield* context.effects.install(effect, function* (input) {
        const result = handler(input, context);
        if (isOperation<Outcome<unknown, unknown>, Y>(result)) {
          return yield* result;
        }
        return { ok: true as const, value: result };
      });
    }
  };
}
