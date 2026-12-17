import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation, Outcome } from "@standard-durability/core";
import type { CapabilityRequest, EffectDefinition, EffectRejection } from "./contracts.ts";
type Success<R> = R extends { readonly ok: true; readonly value: infer V } ? V : never;
type Failure<R> = R extends { readonly ok: false; readonly error: infer E } ? E : never;
type EffectImplementation<C, R, Y> = (context: C) => Operation<R, Y>;
type EffectResolver<C, Raw, Resolved> = (context: C, response: Raw) => Resolved | EffectRejection;

type Input<S extends StandardSchemaV1> = StandardSchemaV1.InferInput<S>;
type Output<S extends StandardSchemaV1> = StandardSchemaV1.InferOutput<S>;

const EFFECT_REJECTION_BRAND = Symbol("sweatpants.effectRejection");

interface BrandedEffectRejection extends EffectRejection {
  readonly [EFFECT_REJECTION_BRAND]: true;
}

/** Reject a candidate effect response or answer from `defineEffect({ resolve })`. */
export function reject(reason: string): EffectRejection {
  const value: BrandedEffectRejection = { [EFFECT_REJECTION_BRAND]: true, reason };
  return Object.freeze(value);
}

/** Recognize a rejection produced by `reject(reason)`, never ordinary response data. */
export function isEffectRejection(value: unknown): value is EffectRejection {
  return typeof value === "object" && value !== null && EFFECT_REJECTION_BRAND in value;
}

/**
 * Define an exchange without constructing a runtime, registry or scoped API.
 * Handlers return Outcome; exceptions are delivery errors. A response schema transforms
 * only success values. An optional pure `resolve(context, response)` hook validates and
 * optionally refines successful replies/answers into a domain value (or returns `reject(reason)`).
 * Default implementations infer both success and failure types. Schema-only declarations
 * have unknown failure data until the author narrows it. Default implementations retain
 * their yielded protocol; only compatible hosts may install them. Schemas and closure
 * dependencies are not cloned or deep-frozen.
 */
export function defineEffect<
  S extends StandardSchemaV1,
  O extends StandardSchemaV1,
  Resolved = Output<O>,
  F extends StandardSchemaV1 = StandardSchemaV1,
>(declaration: {
  key: string;
  context: S;
  response: O;
  failure?: F;
  resolve: EffectResolver<Output<S>, Output<O>, Resolved>;
}): EffectDefinition<Output<S>, Resolved, Input<S>, Input<O>, Output<F>>;
export function defineEffect<
  S extends StandardSchemaV1,
  O extends StandardSchemaV1,
  F extends StandardSchemaV1 = StandardSchemaV1,
>(declaration: {
  key: string;
  context: S;
  response: O;
  failure?: F;
}): EffectDefinition<Output<S>, Output<O>, Input<S>, Input<O>, Output<F>>;
export function defineEffect<
  S extends StandardSchemaV1,
  O extends StandardSchemaV1,
  R extends Outcome<Input<O>, unknown>,
  Y,
  Resolved = Output<O>,
>(
  declaration: {
    key: string;
    context: S;
    response: O;
    resolve: EffectResolver<Output<S>, Output<O>, Resolved>;
  },
  implementation: EffectImplementation<Output<S>, R, Y>,
): EffectDefinition<Output<S>, Resolved, Input<S>, Input<O>, Failure<R>> & {
  readonly implementation: EffectImplementation<Output<S>, R, Y>;
};
export function defineEffect<
  S extends StandardSchemaV1,
  O extends StandardSchemaV1,
  R extends Outcome<Input<O>, unknown>,
  Y,
>(
  declaration: { key: string; context: S; response: O },
  implementation: EffectImplementation<Output<S>, R, Y>,
): EffectDefinition<Output<S>, Output<O>, Input<S>, Input<O>, Failure<R>> & {
  readonly implementation: EffectImplementation<Output<S>, R, Y>;
};
export function defineEffect<S extends StandardSchemaV1, R extends Outcome<unknown, unknown>, Y>(
  declaration: { key: string; context: S },
  implementation: EffectImplementation<Output<S>, R, Y>,
): EffectDefinition<Output<S>, Success<R>, Input<S>, Success<R>, Failure<R>> & {
  readonly implementation: EffectImplementation<Output<S>, R, Y>;
};
/** Native callable contract. The host supplies the implementation through middleware;
 * neither a default handler nor a wire result schema is needed. */
export function defineEffect<S extends StandardSchemaV1, R, E>(declaration: {
  key: string;
  context: S;
  response?: never;
  resolve?: never;
  failure?: never;
}): EffectDefinition<Output<S>, R, Input<S>, R, E>;
export function defineEffect(
  declaration: {
    key: string;
    context: StandardSchemaV1;
    response?: StandardSchemaV1;
    failure?: StandardSchemaV1;
    resolve?: EffectResolver<never, never, unknown>;
  },
  implementation?: EffectImplementation<never, unknown, unknown>,
): EffectDefinition {
  const { key, context, response, resolve } = declaration;
  if (!key.trim()) {
    throw new Error("Empty effect key");
  }
  return Object.freeze({
    id: key,
    context,
    response,
    failure: declaration.failure,
    resolve: resolve as EffectResolver<unknown, unknown, unknown> | undefined,
    implementation,
    *call(context: unknown): Operation<Outcome<unknown, unknown>, CapabilityRequest> {
      // This call owns the correlation between its suspension and its accepted reply.
      return (yield { effect: key, input: context }) as Outcome<unknown, unknown>;
    },
  });
}
