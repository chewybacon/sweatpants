import type { Operation, Outcome } from "@standard-durability/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { defineEffect, type CapabilityRequest, type EffectDefinition } from "@sweatpan.ts/core";
import {
  createRecovery,
  type OwnedJournal,
  type PendingRequest,
  type ResolutionGrant,
} from "@sweatpan.ts/durable";
import type { EffectCapabilities } from "./contracts.ts";
import {
  createProgramGuest,
  type LogicalScope,
  type Communication,
  type Instruction,
  type ResourceRequest,
  type ResourceJournal,
  type Publication,
  type ReplyPort,
  type ReplyTarget,
  type ReturnAddress,
  returnRoute,
  type ReplyAcceptance,
} from "@sweatpan.ts/durable/program";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createEffectCapabilities, parseSchema, finalizeOutcome } from "./effect-capabilities.ts";
import { createHosting } from "./hosting.ts";

type Definitions = Readonly<Record<string, EffectDefinition>>;
type Requirements = Readonly<Record<string, Definitions>>;
export type Operations<D extends Definitions> = {
  readonly [K in keyof D]: D[K] extends EffectDefinition<
    unknown,
    infer R,
    infer I,
    unknown,
    infer E
  >
    ? (input: I) => Operation<Outcome<R, E>, Instruction>
    : never;
};
type Environment<D extends Requirements> = { readonly [K in keyof D]: Operations<D[K]> };

interface Program<S extends StandardSchemaV1, D extends Requirements, R> {
  readonly id: string;
  readonly input: S;
  readonly requires: D;
  run(input: StandardSchemaV1.InferOutput<S>, ctx: Environment<D>): Operation<R, Instruction>;
}

export function defineFunction<S extends StandardSchemaV1, const D extends Requirements, R>(
  program: Program<S, D, R>,
) {
  return Object.freeze(program);
}

/** Construct a vocabulary from the selected operation, not a second dispatch registry. */
function projectOperations<D extends Definitions>(
  definitions: D,
  exchange: Communication["exchange"],
): Operations<D> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(definitions).map(([name, effect]) => [
        name,
        (input: unknown) => exchange(effect, input),
      ]),
    ),
  ) as Operations<D>;
}

type Compose = (library: Communication, scope: LogicalScope) => Communication["exchange"];

/** Bind destinations before composing verbs. A service supports a compact
 * exchange, but only inbox destinations support independent submission. */
export function createFunctionGuest<D extends Requirements, R>(options: {
  binding: string;
  requires: D;
  inbox: readonly EffectDefinition[];
  compose?: Compose | undefined;
  run(ctx: Environment<D>, scope: LogicalScope): Operation<R, Instruction>;
}): ReturnType<typeof createProgramGuest<R>> {
  const { binding, requires, inbox, compose, run } = options;
  const declared = catalog(Object.values(requires).flatMap((group) => Object.values(group)));
  for (const destination of inbox) {
    if (declared.get(destination.id) !== destination) {
      throw new Error("Undeclared inbox destination");
    }
  }
  const interactive = new Set<object>(inbox);
  return createProgramGuest(
    binding,
    (library, scope) => {
      const exchange: Communication["exchange"] = (to, input) => {
        if (declared.get(to.id) !== to) {
          throw new Error("Undeclared exchange destination");
        }
        return interactive.has(to) ? library.exchange(to, input) : to.call(input);
      };
      const operation = compose?.({ ...library, exchange }, scope) ?? exchange;
      const context = Object.fromEntries(
        Object.entries(requires).map(([verb, definitions]) => [
          verb,
          projectOperations(definitions, operation),
        ]),
      );
      return run(context as Environment<D>, scope);
    },
    inbox,
  );
}

function catalog(definitions: readonly EffectDefinition[]) {
  const selected = new Map<string, EffectDefinition>();
  for (const entry of definitions) {
    const other = selected.get(entry.id);
    if (other && entry !== other) {
      throw new Error("Conflicting destination: " + entry.id);
    }
    selected.set(entry.id, entry);
  }
  return selected;
}

export function createResourceHandler<Y>(
  runtime: Runtime<Y>,
  resources: ResourceJournal<Y>,
  destinations: readonly EffectDefinition[],
  binding: string,
  authorize: (effect: string) => void,
) {
  const selected = catalog(destinations);
  return function* local(pending: PendingRequest<CapabilityRequest>) {
    const { request } = pending;
    if (!("resource" in request)) {
      return undefined;
    }
    const instruction = request as ResourceRequest;
    const destination = selected.get(instruction.effect);
    if (!destination || instruction.resource.binding !== binding) {
      throw new Error("Incompatible resource destination");
    }
    authorize(instruction.effect);
    const context =
      instruction.resource.kind === "send"
        ? yield* parseSchema(runtime, destination.context, instruction.input)
        : undefined;
    authorize(instruction.effect);
    return yield* resources.apply({ ...pending, request: instruction }, context, () =>
      authorize(instruction.effect),
    );
  };
}

export class MessageValidationError extends Error {
  override readonly name = "MessageValidationError";
}

export function* resolveMessage<Y>(
  runtime: Runtime<Y>,
  port: ReplyPort<Y>,
  select: (publication: Publication) => Operation<EffectDefinition, Y>,
  reply: ReplyTarget & { outcome: Outcome<unknown, unknown> },
  authorize: () => void,
): Operation<ReplyAcceptance, Y> {
  const target = "grant" in reply ? { grant: reply.grant } : { address: reply.address };
  const candidate = { ...target, raw: reply.outcome, authorize };
  const found = yield* port.inspect(candidate);
  if ("duplicate" in found) {
    return found;
  }
  // A retained receipt needs no live installation. Select only for new work.
  const destination = yield* select(found);
  if (destination.id !== found.request.effect) {
    throw new Error("Incompatible resource binding");
  }
  const validated = yield* runtime.composition.catchError(
    () =>
      finalizeOutcome(runtime, destination, reply.outcome, function* () {
        return found.context;
      }),
    function* (error) {
      throw new MessageValidationError(String(error), { cause: error });
    },
  );
  return yield* port.resolve(candidate, found, validated);
}

type Journal<R, Y> = OwnedJournal<R, CapabilityRequest, unknown, string, unknown, Y>;

export function createProgram<S extends StandardSchemaV1, D extends Requirements, R, Y>(
  runtime: Runtime<Y>,
  program: Program<S, D, R>,
  options: {
    journal: Journal<NoInfer<R>, Y>;
    revision: string;
    matches: (left: CapabilityRequest, right: CapabilityRequest) => boolean;
    authorize?(action: "drive" | "reply" | "list"): void;
    compose?: Compose;
    configure?(effects: EffectCapabilities<Y>): Operation<void, Y>;
  },
) {
  const { journal, revision } = options;
  if (!revision.trim()) {
    throw new Error("Missing program revision");
  }
  const destinations = Object.values(program.requires).flatMap((group) => Object.values(group));
  const selected = catalog(destinations);
  const authorize = () => options.authorize?.("drive");
  const name = program.id + ":" + journal.id;
  const effects = createEffectCapabilities(runtime, name);
  const grant = effects.grant(Object.fromEntries(selected));

  // A drive and a fresh reply must agree on the whole admitted graph.
  // Only a drive with initial input may admit a new execution.
  type Start = { input: StandardSchemaV1.InferInput<S> };
  function* bind(start?: Start) {
    if (options.configure) {
      yield* options.configure(effects);
    }
    const services = new Set<string>();
    for (const id of selected.keys()) {
      if (yield* effects.installed(id)) {
        services.add(id);
      }
    }
    const graph = Object.entries(program.requires).flatMap(([verb, definitions]) =>
      Object.entries(definitions).map(([alias, definition]) => [
        verb,
        alias,
        definition.id,
        services.has(definition.id),
      ]),
    );
    const recipe = JSON.stringify([revision, graph]);
    const state = yield* journal.read();
    if (state.program !== program.id) {
      throw new Error("Incompatible program");
    }
    type Input = { recipe: string; input: unknown; context: StandardSchemaV1.InferOutput<S> };
    let admitted = state.admission?.input as Input | undefined;
    if (!admitted && start) {
      const context = yield* parseSchema(runtime, program.input, start.input);
      authorize();
      admitted = (yield* journal.admit(program.id, {
        recipe,
        input: start.input,
        context,
      })) as Input;
    }
    if (!admitted || admitted.recipe !== recipe) {
      throw new Error("Incompatible program binding");
    }
    if (
      start &&
      !options.matches(
        { effect: program.id, input: start.input },
        { effect: program.id, input: admitted.input },
      )
    ) {
      throw new Error("Conflicting program input");
    }
    return { input: admitted.context, services };
  }

  function* selectReply({ request, binding }: Publication) {
    if (binding !== revision) {
      throw new Error("Incompatible resource binding");
    }
    const { services } = yield* runtime.composition.scoped(() => bind());
    const destination = selected.get(request.effect);
    if (!destination || services.has(request.effect)) {
      throw new Error("Incompatible resource destination");
    }
    return destination;
  }

  function* drive(start?: Start) {
    authorize();
    return yield* runtime.composition.scoped(function* () {
      const { input, services } = yield* bind(start);
      const inbox = destinations.filter((item) => !services.has(item.id));
      const recovery = createRecovery<R, CapabilityRequest, Y, unknown, string>(
        runtime.composition,
        {
          name: name + ":recovery",
          program: program.id,
          matches: options.matches,
          *acquire() {
            authorize();
            return createFunctionGuest({
              binding: revision,
              requires: program.requires,
              inbox,
              compose: options.compose,
              run: (ctx) => program.run(input, ctx),
            });
          },
        },
      );
      const host = createHosting(runtime.composition, {
        name: name + ":host",
        journal,
        recovery: recovery.operations,
        attempts: journal.attempts,
        handle: grant.handle,
        local: createResourceHandler(runtime, journal.resources, inbox, revision, authorize),
      });
      yield* host.around(grant.admission);
      yield* host.around({
        *child([pending], next) {
          authorize();
          if (!("resource" in pending.request) && !services.has(pending.request.effect)) {
            throw new Error("No installed service for destination");
          }
          return yield* next(pending);
        },
      });
      return yield* host.operations.run();
    });
  }
  return {
    run: () => drive(),
    start: (input: StandardSchemaV1.InferInput<S>) => drive({ input }),
    *available() {
      options.authorize?.("list");
      return (yield* journal.read()).publications ?? [];
    },
    respond,
    inbox<C, T, I, W, E>(destination: EffectDefinition<C, T, I, W, E>) {
      if (selected.get(destination.id) !== destination) {
        throw new Error("Undeclared inbox destination");
      }
      type Message = { address: ReturnAddress<W, E>; outcome: Outcome<W, E> };
      const context: StandardSchemaV1<Message> = {
        "~standard": {
          version: 1,
          vendor: "sweatpants",
          validate(raw) {
            const value = raw as Message;
            if (
              value?.address?.effect !== destination.id ||
              typeof value.address.ref?.allocation !== "string" ||
              typeof value.address.ref.id !== "string" ||
              typeof value.address.binding !== "string"
            ) {
              return { issues: [{ message: "Invalid return address" }] };
            }
            return { value };
          },
        },
      };
      const transport = defineEffect(
        { key: returnRoute(destination.id), context },
        function* (message) {
          const receipt = yield* deliver({ address: message.address, outcome: message.outcome });
          return { ok: true as const, value: receipt };
        },
      );
      return {
        transport,
        *messages() {
          options.authorize?.("list");
          const items = (yield* journal.read()).publications ?? [];
          return items
            .filter((item) => item.request.effect === destination.id)
            .map((item) => {
              if (item.binding !== revision) {
                throw new Error("Incompatible resource binding");
              }
              return { request: item.context as C, replyTo: item.replyTo as ReturnAddress<W, E> };
            });
        },
      };
    },
  };
  function deliver(reply: ReplyTarget & { outcome: Outcome<unknown, unknown> }) {
    return resolveMessage(runtime, journal.resources, selectReply, reply, () =>
      options.authorize?.("reply"),
    );
  }
  function respond(reply: { grant: ResolutionGrant; outcome: Outcome<unknown, unknown> }) {
    return deliver({ grant: reply.grant, outcome: reply.outcome });
  }
}
