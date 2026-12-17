import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import type { GuestPlacement } from "@sweatpan.ts/execution";
import { createFunctionGuest, createResourceHandler } from "@sweatpan.ts/hosting/program";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createNativeSampler, toolSample } from "./sampling.ts";
import type { ToolAcquisition } from "./contracts/internal.ts";
import type { ToolContext, ToolProgram } from "./contracts/authoring.ts";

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
  tool: ToolProgram<S, D, L, R>,
  input: StandardSchemaV1.InferOutput<S>,
  recording: Pick<ToolContext<D, L, Y>, "record" | "await"> &
    Partial<Pick<ReturnType<typeof createNativeSampler>, "sample">> = {
    record: noRecordedClosure,
    await: noRecordedClosure,
  },
  services: ReadonlySet<string> = new Set(),
) {
  return createFunctionGuest({
    binding: tool.id,
    requires: { call: tool.capabilities, elicit: tool.elicits },
    inbox: Object.values(tool.elicits).filter((effect) => !services.has(effect.id)),
    run({ call, elicit }, scope) {
      return tool.body(input, {
        scope,
        capabilities: call,
        call,
        ...recording,
        elicit,
      });
    },
  });
}

/** Rebuild the same projection on a worker without transporting handlers. */
export function createPlacedToolGuest<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
>(tool: ToolProgram<S, D, L, R>, input: unknown) {
  const declared = new Set(Object.values(tool.elicits).map((effect) => effect.id));
  if (
    !input ||
    typeof input !== "object" ||
    !("context" in input) ||
    !("services" in input) ||
    !Array.isArray(input.services) ||
    !input.services.every((id) => declared.has(id))
  ) {
    throw new Error("Incompatible tool placement");
  }
  return createToolGuest(
    tool,
    input.context as StandardSchemaV1.InferOutput<S>,
    undefined,
    new Set(input.services),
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
  tool: ToolProgram<S, D, L, R>,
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
      const services = new Set<string>();
      for (const destination of Object.values(tool.elicits)) {
        if (yield* effects.installed(destination.id)) {
          services.add(destination.id);
        }
      }
      if (placement) {
        return yield* placement.acquire<R, CapabilityRequest>({
          program: tool.id,
          input: { context: input, services: [...services] },
        });
      }
      const grant = fresh();
      yield* grant.install();
      yield* current.set(grant);
      return createToolGuest(
        tool,
        input,
        {
          record: grant.record,
          sample: grant.sampler.sample,
          *await(start, options) {
            const outcome = yield* grant.record(function* () {
              const value = yield* runtime.fromPromise(async (signal) => start(signal));
              return { ok: true as const, value };
            }, options.record);
            return outcome.value;
          },
        },
        services,
      );
    },
  });
  return {
    ...api,
    admission,
    local: (resources) =>
      createResourceHandler(runtime, resources, Object.values(tool.elicits), tool.id, () => {}),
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
