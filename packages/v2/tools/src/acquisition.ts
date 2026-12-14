import type { Operation, Outcome } from "@standard-durability/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import { createScopedGuest, type GuestPlacement } from "@sweatpan.ts/execution";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createNativeSampler, toolSample } from "./sampling.ts";
import type { ToolAcquisition } from "./contracts/internal.ts";
import type { ToolContext, ToolDefinition } from "./contracts/authoring.ts";

function noRecordedClosure(): never {
  throw new Error(
    "Worker guests must request a host capability instead of recording a local closure",
  );
}

/** Create a guest from admitted input. Remote placements can request declared effects
 * and elicitations, but cannot transport local record/await callbacks. */
export function createToolGuest<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
  Y,
>(
  tool: ToolDefinition<S, D, L, R>,
  input: StandardSchemaV1.InferOutput<S>,
  recording: Pick<ToolContext<D, L, Y>, "record" | "await"> &
    Partial<Pick<ReturnType<typeof createNativeSampler>, "sample">> = {
    record: noRecordedClosure,
    await: noRecordedClosure,
  },
) {
  function* requireOutcome<T, E>(
    operation: Operation<Outcome<T, E>, CapabilityRequest>,
    message?: string | ((error: E) => string),
  ): Operation<T, CapabilityRequest> {
    const outcome = yield* operation;
    if (!outcome.ok) {
      const text =
        typeof message === "function"
          ? message(outcome.error)
          : (message ??
            (outcome.error instanceof Error ? outcome.error.message : String(outcome.error)));
      throw new Error(text, { cause: outcome.error });
    }
    return outcome.value;
  }
  const capabilities = Object.fromEntries(
    Object.entries(tool.capabilities).map(([key, effect]) => [key, effect.call]),
  ) as ToolContext<D, L, Y>["capabilities"];
  const call = Object.fromEntries(
    Object.entries(tool.capabilities).map(([key, effect]) => [
      key,
      (context: unknown) => requireOutcome(effect.call(context)),
    ]),
  ) as ToolContext<D, L, Y>["call"];
  const ask = Object.fromEntries(
    Object.entries(tool.elicits).map(([key, effect]) => [
      key,
      (context: unknown) => requireOutcome(effect.call(context)),
    ]),
  ) as ToolContext<D, L, Y>["ask"];
  return createScopedGuest((scope) =>
    tool.body(input, {
      scope,
      capabilities,
      call,
      ask,
      ...recording,
      elicit<K extends keyof L>(key: K, ...args: Parameters<L[K]["call"]>) {
        return tool.elicits[key].call(args[0]) as ReturnType<L[K]["call"]>;
      },
    }),
  );
}

/**
 * Assemble native tool acquisition as a scoped middleware API. The caller supplies
 * admitted input, installs handlers and retains the owning scope through delivery.
 * This does not admit input, open a journal, schedule a host or choose placement.
 */
export function createToolAcquisition<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
  Y,
>(
  runtime: Runtime<Y>,
  effects: EffectCapabilities<Y>,
  tool: ToolDefinition<S, D, L, R>,
  name: string,
  placement?: GuestPlacement<Y>,
): ToolAcquisition<StandardSchemaV1.InferOutput<S>, R, Y> {
  // Capability and elicitation aliases are separate authored namespaces.
  const selected: Record<string, EffectDefinition> = Object.fromEntries([
    ...Object.entries(tool.capabilities).map(([key, effect]) => [`capability:${key}`, effect]),
    ...Object.entries(tool.elicits).map(([key, effect]) => [`elicit:${key}`, effect]),
  ]);
  function fresh() {
    return { ...effects.grant(selected, { record: true }), sampler: createNativeSampler() };
  }
  // A persisted child can resume before parent acquisition. Admission depends
  // only on declared effects (including recorded work), not on a live body's
  // scoped record implementation. Each acquired body still gets its own grant.
  const remoteGrant = effects.grant(selected);
  const admission = placement ? remoteGrant.admission : fresh().admission;
  const current = runtime.composition.createContext<ReturnType<typeof fresh>>(`${name}:grant`);
  const api = runtime.composition.createApi<{
    acquire: ToolAcquisition<StandardSchemaV1.InferOutput<S>, R, Y>["operations"]["acquire"];
  }>(name, {
    *acquire(input) {
      if (placement) {
        return yield* placement.acquire<R, CapabilityRequest>({ program: tool.id, input });
      }
      const grant = fresh();
      yield* grant.install();
      yield* current.set(grant);
      return createToolGuest(tool, input, {
        record: grant.record,
        sample: grant.sampler.sample,
        *await(start, options) {
          const outcome = yield* grant.record(function* () {
            const value = yield* runtime.fromPromise(async (signal) => start(signal));
            return { ok: true as const, value };
          }, options.record);
          return outcome.value;
        },
      });
    },
  });
  return {
    ...api,
    admission,
    *handle(request) {
      if (placement) {
        return yield* remoteGrant.handle(request);
      }
      const grant = yield* current.expect();
      const outcome = yield* grant.handle(request);
      return request.effect === toolSample.id ? grant.sampler.accept(outcome) : outcome;
    },
  };
}
