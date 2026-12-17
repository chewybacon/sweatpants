import type { Operation, Outcome } from "@standard-durability/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ChildLink } from "@sweatpan.ts/durable";
import { verifyOwner } from "@sweatpan.ts/durable/owned";
import type { GuestPlacement } from "@sweatpan.ts/execution";
import { childHostingResult, type EffectCapabilities } from "@sweatpan.ts/hosting";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ToolProgram } from "./contracts/authoring.ts";
import type {
  InvocationProgram,
  ToolHostOptions,
  ToolRunContext,
  ToolStorage,
} from "./contracts/host.ts";
import type {
  OwnedBinding,
  ToolEffects,
  ToolRouting,
  ToolSession,
  ToolSessionOptions,
} from "./contracts/internal.ts";
import { isAuthoredTool } from "./define-tool.ts";
import { directTools } from "./invocation-catalog.ts";
import { installToolRouting } from "./middleware.ts";
import { createToolSession } from "./session.ts";
import { toolDecision } from "./decision.ts";
import { toolSample } from "./sampling.ts";

function checkRevision(value: string) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("A non-empty routing revision is required");
  }
}

export function routingPolicy(policy?: ToolRouting): ToolRouting | undefined {
  if (policy === undefined) {
    return undefined;
  }
  if (policy?.fallback !== "authored" && policy?.fallback !== "none") {
    throw new Error("Invalid tool routing fallback");
  }
  checkRevision(policy.revision);
  return Object.freeze({ fallback: policy.fallback, revision: policy.revision });
}

function checkPlacement<Y>(placement?: GuestPlacement<Y>) {
  if (placement !== undefined && typeof placement?.acquire !== "function") {
    throw new Error("Invalid guest placement");
  }
}

/** One driver slot per declaration, not per alias. The runtime enforces one
 * installation per scope and restores the inherited driver on scope exit. */
function createSelections<Y>(runtime: Runtime<Y>, effects: EffectCapabilities<Y>) {
  function slot(tool: EffectDefinition) {
    return runtime.composition.createApi<{
      selected(): Operation<OwnedBinding<Y> | undefined, Y>;
    }>("owned:" + tool.id, {
      *selected() {
        return undefined;
      },
    });
  }
  const slots = new Map<EffectDefinition, ReturnType<typeof slot>>();
  function forTool(tool: EffectDefinition) {
    let binding = slots.get(tool);
    if (!binding) {
      effects.api(tool); // Enforce declaration identity in the shared effect registry.
      binding = slot(tool);
      slots.set(tool, binding);
    }
    return binding;
  }
  function* install<C, R, I, O, E>(
    definition: EffectDefinition<C, R, I, O, E> & {
      readonly implementation?: (input: C) => Operation<Outcome<O, E>, Y>;
    },
    implementation:
      | OwnedBinding<Y>
      | ((input: C) => Operation<Outcome<O, E>, Y>)
      | undefined = definition.implementation,
  ): Operation<void, Y> {
    if (!isAuthoredTool(definition)) {
      if (typeof implementation !== "function") {
        throw new Error("Expected an ordinary effect handler");
      }
      yield* effects.install(definition, implementation);
      return;
    }
    if (!implementation || typeof implementation !== "object" || implementation.kind !== "owned") {
      throw new Error("Expected an owned tool binding");
    }
    const { revision, placement } = implementation;
    checkRevision(revision);
    checkPlacement(placement);
    yield* forTool(definition).install({
      *selected() {
        return { kind: "owned", revision, placement };
      },
    });
  }
  const installer: ToolEffects<Y> = {
    ...effects,
    install,
    provide(definition, handler) {
      if (isAuthoredTool(definition)) {
        throw new Error("Expected an owned tool binding");
      }
      return effects.provide(definition, handler);
    },
  };
  return { installer, forTool };
}

type Recipe<Y> = Omit<ToolHostOptions<Y>, "name" | "storage"> &
  Pick<ToolStorage<Y>, "matches"> & {
    /** Only an independently verified pre-versioning deployment can supply this proof. */
    readonly legacyLocal?: boolean;
    authorize?(effect: string): void;
    missing?(program: string, request: string): never;
    incompatible?(program: string, request: string): never;
  };

/** Run an already admitted execution. Only the recipe recurs; the typed
 * callback, owned link, placement choice and journal belong to one call. */
export function createToolRunner<Y>(runtime: Runtime<Y>, options: Recipe<Y>) {
  const routing = routingPolicy(options.routing);
  checkPlacement(options.placement);
  const { sample, decide, matches, recovery } = options;

  function missing(program: string, request: string): never {
    if (options.missing) {
      return options.missing(program, request);
    }
    throw new Error(`Missing binding for ${program} at ${request}`);
  }

  function select(
    { id: program, callResult }: { id: string; callResult: "value" | "outcome" },
    request: string,
    explicit?: OwnedBinding<Y>,
    existing?: ChildLink,
  ) {
    if (!explicit && routing?.fallback === "none" && !existing) {
      return missing(program, request);
    }
    // An explicit selection without a placement deliberately overrides a worker.
    const placement = explicit ? explicit.placement : options.placement;
    if (placement && !explicit && !routing) {
      throw new Error("A default worker requires a trusted routing revision");
    }
    // The binding revision identifies an explicit deployment. For a default
    // placement the policy revision owns that same obligation.
    const binding = JSON.stringify([
      callResult === "outcome" ? "owned/outcome/1" : "owned/1",
      routing?.revision ?? null,
      routing?.fallback ?? "authored",
      options.simulation ? "simulation" : "normal",
      explicit ? "explicit" : "default",
      program,
      placement ? "placed" : "local",
      explicit?.revision ?? (placement ? routing?.revision : "authored/1"),
    ]);
    if (existing && (existing.binding !== binding || (!explicit && routing?.fallback === "none"))) {
      if (
        existing.binding === undefined &&
        callResult === "value" &&
        options.legacyLocal &&
        !explicit &&
        !routing &&
        !placement
      ) {
        return {};
      }
      if (options.incompatible) {
        return options.incompatible(program, request);
      }
      throw new Error(`Incompatible owned binding for ${program} at ${request}`);
    }
    return { binding, placement };
  }

  function* defaults(effects: EffectCapabilities<Y>) {
    if (sample) {
      yield* effects.install(toolSample, sample);
    }
    if (decide) {
      yield* effects.install(toolDecision, function* (request) {
        const value = yield* decide.decide(request);
        return { ok: true as const, value };
      });
    }
  }

  function runSession<
    S extends StandardSchemaV1,
    D extends Record<string, EffectDefinition>,
    L extends Record<string, EffectDefinition>,
    R,
  >(
    tool: ToolProgram<S, D, L, R>,
    binding: Pick<ToolSessionOptions<unknown, unknown, NoInfer<R>, Y>, "journal" | "child"> & {
      configure?(
        context: ToolRunContext<Y, StandardSchemaV1.InferOutput<S>, NoInfer<R>>,
      ): Operation<void, Y>;
    },
    selection: { placement?: GuestPlacement<Y> } = options,
  ) {
    return createToolSession(runtime, tool, {
      journal: binding.journal,
      child: binding.child,
      matches,
      recovery,
      placement: selection.placement,
      defaults,
      *configure(session) {
        const context = yield* configureNode(tool, session);
        if (options.configure) {
          yield* options.configure(context);
        }
        if (binding.configure) {
          yield* binding.configure(context);
        }
      },
    }).run();
  }

  function* configureNode<I, O, R>(
    tool: InvocationProgram,
    session: ToolSession<I, O, R, Y>,
  ): Operation<ToolRunContext<Y, O, R>, Y> {
    const { host, journal } = session;
    const selections = createSelections(runtime, session.effects);
    const children = directTools(tool);
    if (options.simulation || options.authorize || options.missing) {
      const services = new Set(
        Object.values(tool.capabilities)
          .filter((entry) => !isAuthoredTool(entry))
          .map((entry) => entry.id),
      );
      const questions = new Set(Object.values(tool.elicits).map((entry) => entry.id));
      yield* host.around({
        *child([pending], next) {
          const id = pending.request.effect;
          options.authorize?.(id);
          if (
            options.simulation &&
            questions.has(id) &&
            !options.simulation.responders.includes(id)
          ) {
            return missing(tool.id, pending.id);
          }
          if (services.has(id) && !(yield* session.effects.installed(id))) {
            return missing(tool.id, pending.id);
          }
          return yield* next(pending);
        },
      });
    }
    for (const child of children) {
      const slot = selections.forTool(child);
      yield* installToolRouting(runtime, host, journal, {
        tool: child,
        *select(pending, existing) {
          const explicit = yield* slot.operations.selected();
          const chosen = select(child, pending.id, explicit, existing);
          if (existing) {
            yield* verifyOwner(runtime.composition, journal, session.recovery, matches);
          }
          return chosen;
        },
        *run(owned, placement) {
          const result = yield* runSession(
            child,
            {
              journal: owned.journal,
              child: owned.link,
            },
            { placement },
          );
          return childHostingResult(result);
        },
      });
    }
    return {
      tool,
      journal,
      effects: selections.installer,
      acquisition: session.acquisition,
      recovery: session.recovery,
      host,
    };
  }
  return runSession;
}
