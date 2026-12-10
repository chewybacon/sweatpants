import type { Operation, Outcome } from "@standard-durability/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition, EffectRejection } from "@sweatpan.ts/core";
import { isEffectRejection } from "@sweatpan.ts/core/internal";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type {
  ToolDecisionEffect,
  ToolDefinition,
  ToolSampleEffect,
} from "./contracts/authoring.ts";
import { isAuthoredTool } from "./define-tool.ts";
import { toolSample } from "./sampling.ts";
import { toolDecision } from "./decision.ts";

const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;

type IsBuiltInOrChildEffect<E> =
  E extends ToolDefinition<any, any, any, any>
    ? true
    : [E] extends [ToolSampleEffect]
      ? [ToolSampleEffect] extends [E]
        ? true
        : false
      : [E] extends [ToolDecisionEffect]
        ? [ToolDecisionEffect] extends [E]
          ? true
          : false
        : false;

/** Exhaustive capability map for a tool's custom host capabilities.
 * Authored child tools and built-in `sample` / `decide` are host-provided and omitted here.
 * Plain functions return a value (or `reject(reason)` for a domain failure);
 * generator functions (`function*`) return `Operation<Outcome<O, E>, Y>`. */
export type ToolCapabilityHandlers<D extends Record<string, EffectDefinition>, Context, Y> = {
  readonly [K in keyof D as IsBuiltInOrChildEffect<D[K]> extends true
    ? never
    : K]: D[K] extends EffectDefinition<infer C, unknown, unknown, infer O, infer E>
    ? (input: C, context: Context) => O | EffectRejection | Operation<Outcome<O, E>, Y>
    : never;
};

/** Synchronous or runtime-agnostic capability map: works under any runtime without `<Y>` annotations. */
export type SyncToolCapabilityHandlers<D extends Record<string, EffectDefinition>> = {
  readonly [K in keyof D as IsBuiltInOrChildEffect<D[K]> extends true
    ? never
    : K]: D[K] extends EffectDefinition<infer C, unknown, unknown, infer O, infer E>
    ? (input: C) => O | EffectRejection | Operation<Outcome<O, E>, never>
    : never;
};

function isGeneratorFunction(fn: unknown): boolean {
  return typeof fn === "function" && fn instanceof GeneratorFunction;
}

function isRuntimeOperation<T, Y>(value: unknown): value is Operation<T, Y> {
  if (!value || typeof value !== "object") {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  // Generator objects (from function*) or Effect/Operation structs exposing next/Symbol.iterator
  // without being built-in collection/binary/web iterables (Array, TypedArray, Map, Set, URLSearchParams, Headers).
  if (typeof (value as Iterator<unknown>).next === "function" && Symbol.iterator in value) {
    return true;
  }
  if (proto === null || proto === Object.prototype) {
    return (
      Symbol.iterator in value && typeof (value as Operation<T, Y>)[Symbol.iterator] === "function"
    );
  }
  // Effect instances from `effect` have the `effect/Effect` symbol marker.
  return Symbol.for("effect/Effect") in value;
}

/** Exhaustively implement every custom host capability declared on an authored tool.
 * Missing a capability is a compile-time error. Plain functions return the value directly
 * (or `reject(reason)` for domain failure); generator functions (`function*`) return an `Outcome`.
 * Synchronous and non-yielding generator handlers work under every runtime without `<Y>`. */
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
    ([, effect]) => !isAuthoredTool(effect) && effect !== toolSample && effect !== toolDecision,
  );
  for (const [key] of entries) {
    if (typeof (handlers as Record<string, unknown>)[key] !== "function") {
      throw new Error(`Missing capability implementation for ${tool.id}.${key}`);
    }
  }
  return function* (context: Context) {
    for (const [key, effect] of entries) {
      const handler = (handlers as Record<string, (input: unknown, ctx: Context) => unknown>)[key]!;
      const generatorHandler = isGeneratorFunction(handler);
      yield* context.effects.install(effect, function* (input) {
        const result = handler(input, context);
        if (generatorHandler || isRuntimeOperation<Outcome<unknown, unknown>, Y>(result)) {
          return yield* result as Operation<Outcome<unknown, unknown>, Y>;
        }
        if (isEffectRejection(result)) {
          return { ok: false as const, error: result.reason };
        }
        return { ok: true as const, value: result };
      });
    }
  };
}
