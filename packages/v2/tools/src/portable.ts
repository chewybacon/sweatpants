import { z } from "zod";
import type { Operation } from "@standard-durability/core";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import { portable, type Json } from "@sweatpan.ts/core/portable";
import type { OwnedJournal, PendingRequest } from "@sweatpan.ts/durable";
import type { ToolEffects } from "./contracts/internal.ts";
import { childHostingResult, type ChildHostingResult } from "@sweatpan.ts/hosting";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ToolDefinition } from "./contracts/authoring.ts";
import type { InvocationProgram, InvocationReply, ToolHostOptions } from "./contracts/host.ts";
import { isAuthoredTool } from "./define-tool.ts";
import { createToolRunner, routingPolicy } from "./routing.ts";
import { indexInvocationTools } from "./invocation-catalog.ts";
import { InteractionReplyInvalid, respondToInteraction } from "./interaction-request.ts";
import { openToolChild } from "./middleware.ts";
import { schema, verifiedContract, type Contracts } from "./portable-contract.ts";

export { contractText, pairDefinition, type Contracts, type Shape } from "./portable-contract.ts";

export interface PortableServices<Y> extends Pick<
  ToolHostOptions<Y>,
  "storage" | "sample" | "decide" | "routing"
> {
  readonly runtime: Runtime<Y>;
  readonly implementation: string;
  readonly simulation?: { readonly responders: readonly string[] };
  effects?(context: { effects: ToolEffects<Y> }): Operation<void, Y>;
}

type Journal<R, Y> = OwnedJournal<R, CapabilityRequest, unknown, string, unknown, Y>;
type Binding = { tool: InvocationProgram; accepts(value: unknown): boolean };
type CallerView = {
  name: string;
  description: string;
  parameters: object;
  result: object;
  examples?: Json[];
};
type Refusal = (code: string) => unknown;

/** Project before SQLite sees the terminal value. A non-serializable return must
 * not strand a child that has already issued a ticket. Handler exceptions never
 * enter this generator: they leave an occupied delivery in the child journal. */
function checked({ tool, accepts }: Binding, refusal: Refusal) {
  const definition = tool as ToolDefinition<
    InvocationProgram["context"],
    InvocationProgram["capabilities"],
    InvocationProgram["elicits"],
    unknown
  >;
  return {
    ...definition,
    *body(...args: Parameters<typeof definition.body>) {
      let value: unknown;
      try {
        value = yield* definition.body(...args);
      } catch {
        return refusal("call-failed");
      }
      try {
        const reply = { ok: true, value };
        if (accepts(value) && portable(reply)) {
          return reply;
        }
      } catch {
        return refusal("invalid-result");
      }
      return refusal("invalid-result");
    },
  };
}

/** Keep declarations and implementations behind the host. A caller gets data
 * and a stable reference, never a reconstructed executable declaration. */
export function createPortableHost<Y>(
  services: PortableServices<Y>,
  tools: readonly InvocationProgram[],
  options: {
    digest(value: string): string;
    refusal: Refusal;
    missing(): never;
    incompatible(): never;
    development?: Contracts;
    supplied?: Contracts;
  },
) {
  const { runtime } = services;
  const routing = routingPolicy(services.routing);
  const { tools: declarations } = indexInvocationTools(tools);
  const bindings = new Map<string, Binding>();
  const labels = new Map<
    string,
    { name: string; actions: Map<string, string>; questions: Map<string, string> }
  >();
  for (const [id, definition] of declarations) {
    const questions = new Map(
      Object.entries(definition.elicits).map(([key, entry]) => [entry.id, key]),
    );
    const actions = new Map(
      Object.entries(definition.capabilities).map(([key, entry]) => [entry.id, key]),
    );
    labels.set(id, { name: definition.name ?? id, questions, actions });
  }
  const entries = tools.map((tool) => {
    if (!("call" in tool) || !isAuthoredTool(tool as Parameters<typeof isAuthoredTool>[0])) {
      throw new Error(tool.id + ": not an authored tool");
    }
    if (bindings.has(tool.id)) {
      throw new Error(tool.id + ": duplicate identity");
    }
    const { revision, result, accepts } = verifiedContract(
      tool,
      options.digest,
      options.development,
      options.supplied,
    );
    bindings.set(tool.id, { tool, accepts });
    const name = tool.name ?? tool.id;
    const examples = tool.context instanceof z.ZodType ? tool.context.meta()?.examples : undefined;
    const detail: CallerView = {
      name,
      description: tool.description || name,
      parameters: schema(tool.context, tool.id),
      result,
    };
    if (Array.isArray(examples) && portable(examples)) {
      detail.examples = examples;
    }
    return { id: tool.id, revision, detail };
  });

  function* invoke<R>(
    journal: Journal<R, Y>,
    pending: PendingRequest<CapabilityRequest>,
    reference: string,
    authorize: (effect: string) => void,
    legacyLocal = false,
  ): Operation<ChildHostingResult | undefined, Y> {
    const binding = bindings.get(reference);
    if (!binding) {
      throw new Error("Unknown function reference");
    }
    const child = yield* openToolChild(
      runtime,
      journal,
      pending,
      binding.tool,
      (value: unknown) => ({ ok: true, value }),
    );
    if (!child) {
      return undefined;
    }
    const run = createToolRunner(runtime, {
      matches: services.storage.matches,
      routing,
      simulation: services.simulation,
      missing: options.missing,
      incompatible: options.incompatible,
      legacyLocal,
      sample: services.sample,
      decide: services.decide,
      authorize,
      configure: services.effects,
    });
    const result = yield* run(checked(binding, options.refusal), {
      journal: child.journal,
      child: child.link,
    });
    return childHostingResult(result);
  }

  function* respond<R>(journal: Journal<R, Y>, reply: Required<InvocationReply>) {
    const { target } = reply;
    const child = yield* journal.openDescendantInteractions(target.execution);
    const declaration = declarations.get(target.program);
    if (!declaration || child.link.program !== target.program) {
      return false;
    }
    const { interactions } = child.journal;
    return yield* runtime.composition.catchError(
      function* () {
        yield* respondToInteraction(
          runtime,
          {
            request: interactions.request,
            respond(key, value) {
              const recorded = { ...value, reply };
              return interactions.respond(key, recorded);
            },
          },
          declaration,
          reply,
        );
        return true;
      },
      function* (error) {
        if (error instanceof InteractionReplyInvalid) {
          return false;
        }
        throw error;
      },
    );
  }

  const implementation = options.digest(
    JSON.stringify([...declarations.values()].map((tool) => [tool.id, tool.body.toString()])),
  );
  return { entries, implementation, routing, labels, invoke, respond };
}
export type PortableHost<Y> = ReturnType<typeof createPortableHost<Y>>;
