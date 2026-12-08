import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as matches } from "node:util";
import type { StandardSchemaV1 as Schema } from "@standard-schema/spec";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import { createRuntime, type EffectionYield } from "@sweatpan.ts/runtime-effection";
import { createSqliteJournalStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { createToolHost, type ToolDefinition } from "@sweatpan.ts/tools";
import { createToolSession, type ToolSampleEffect } from "@sweatpan.ts/tools/internal";
import { z } from "zod";

import { catalogProvider, sampleJson } from "./sampler.ts";
import { dispatch, receive } from "./local-dispatch.ts";
import type {
  HostedAgent,
  HostedAgentOptions,
  LocalHostOptions,
  LocalQuestion,
} from "./contracts.ts";
import type { Effects, ElicitInput, LocalOperation, Reply, Responder } from "./types.ts";

/** Single-process Node host. The path and model bindings are application choices.
 * Version model references and program IDs when changing their semantics. */
export function createLocalHost({ database, resolveProvider = catalogProvider }: LocalHostOptions) {
  const db = new DatabaseSync(database);
  const runtime = createRuntime();
  // A physical peer store is an address, not a declaration that needs registration.
  const namespace = database === ":memory:" ? randomUUID() : realpathSync(database);
  const busy = new Set<string>();
  let closed = false;
  async function command<T>(id: string, work: () => LocalOperation<T>) {
    if (closed) {
      throw new Error("Application closed");
    }
    if (busy.has(id)) {
      throw new Error("Execution already in progress");
    }
    busy.add(id);
    try {
      return await runtime.start(work).result;
    } finally {
      busy.delete(id);
    }
  }
  function journalStore<R>(id: string, program: string) {
    return createSqliteJournalStore<R, CapabilityRequest, unknown, string, unknown, EffectionYield>(
      {
        id,
        program,
        connection: createNodeSqliteConnection(db),
        equals: matches,
        serialization: {
          *resolve() {
            return v8Serializer;
          },
        },
      },
    );
  }
  function journal<R>(id: string, program: string) {
    return journalStore<R>(id, program).open();
  }
  // Program roots share one configured host; each command opens its own journal binding.
  const programs = createToolHost(runtime, {
    name: "pick-move/programs",
    storage: {
      matches,
      *acquire(id, program) {
        return journalStore<unknown>(id, program);
      },
    },
  }).operations;
  return {
    close() {
      if (busy.size) {
        throw new Error("Cannot close a running application");
      }
      if (!closed) {
        db.close();
        closed = true;
      }
    },
    host<S extends Schema, D extends Effects & { sample: ToolSampleEffect }, L extends Effects, R>(
      tool: ToolDefinition<S, D, L, R>,
      { id, model }: HostedAgentOptions,
    ): HostedAgent<Schema.InferInput<S>, R> {
      if (closed || !id.trim() || !model.trim()) {
        throw new Error("Expected an open host, agent ID and model");
      }
      const identity = JSON.stringify(["agent", namespace, id, tool.id, model]);
      function* perform(
        source: "direct" | "offer",
        key: string,
        input: Schema.InferInput<S>,
      ): LocalOperation<R> {
        const execution = JSON.stringify(["agent", id, source, key]);
        if (closed) {
          throw new Error("Agent host closed");
        }
        if (busy.has(execution)) {
          throw new Error("Agent request already in progress");
        }
        busy.add(execution);
        try {
          // Pin only this started invocation. Reconfiguring a handle is harmless;
          // repeating an old request under incompatible semantics is not.
          if (source === "direct") {
            yield* journal<never>(
              JSON.stringify(["direct-request", id, key]),
              "local/invocation/1",
            ).admit("local/invocation/1", { program: tool.id, model });
          }
          const store = journal<R>(execution, tool.id);
          const session = createToolSession(runtime, tool, {
            journal: store,
            matches,
            *configure({ effects }) {
              yield* effects.install(tool.capabilities.sample, function* (req) {
                return {
                  ok: true,
                  value: yield* sampleJson(resolveProvider(runtime, model), req),
                };
              });
            },
          });
          const result = yield* session.start(input);
          if (result.state !== "completed") {
            throw new Error(`Responder did not complete: ${result.state}`);
          }
          return result.value;
        } finally {
          busy.delete(execution);
        }
      }
      return Object.freeze<HostedAgent<Schema.InferInput<S>, R>>({
        id,
        identity,
        invoke: (key, input) => runtime.start(() => perform("direct", key, input)).result,
        [receive]: (key, input) => perform("offer", key, input),
      });
    },
    program<S extends Schema, D extends Effects, L extends Effects, R>(
      tool: ToolDefinition<S, D, L, R>,
    ) {
      return {
        onElicit<K extends keyof L & string, Slot extends string>(
          name: K,
          responders: Record<Slot, Responder<L[K]>>,
          select: (input: ElicitInput<L[K]>) => NoInfer<Slot>,
        ) {
          // A slot without an automated responder leaves its question with the caller.
          const slots = new Map<string, string>();
          const roster = new Map<string, Responder<L[K]>>();
          for (const [slot, agent] of Object.entries<Responder<L[K]>>(responders)) {
            const address = agent?.identity ?? JSON.stringify(["caller", slot]);
            slots.set(slot, address);
            roster.set(address, agent);
          }
          const question = tool.elicits[name];
          if (!question) {
            throw new Error("Unknown elicitation");
          }
          type Input = ElicitInput<L[K]>;
          type Answer = Reply<L[K]>;
          return {
            run(
              id: string,
              input: Schema.InferInput<S>,
            ): Promise<LocalQuestion<Input, Answer> | { state: "completed"; value: R }> {
              const root = JSON.stringify(["program", tool.id, id]);
              return command(root, function* () {
                let step = yield* programs.invoke(tool, root, input);
                while (step.state === "waiting") {
                  const [interaction] = step.interactions;
                  if (
                    step.interactions.length !== 1 ||
                    interaction.target.execution !== root ||
                    interaction.key !== name
                  ) {
                    throw new Error("Unhandled elicitation");
                  }
                  const turn = interaction.request.input as Input;
                  const grant = interaction.grant;
                  const offer = JSON.stringify(["offer", root, grant.resolutionId]);
                  const store = journal<Reply<typeof dispatch.elicits.reply>>(offer, dispatch.id);
                  const delivery = createToolSession(runtime, dispatch, {
                    journal: store,
                    matches,
                  });
                  const stored = yield* store.read();
                  let address: string;
                  if (stored.admission) {
                    address = z.string().parse(stored.admission.input);
                  } else {
                    const selected = slots.get(select(structuredClone(turn)));
                    if (!selected) {
                      throw new Error("No responder for this request");
                    }
                    address = selected;
                  }
                  let receipt = stored.admission
                    ? yield* delivery.run()
                    : yield* delivery.start(address);
                  if (receipt.state === "waiting") {
                    const recipient = roster.get(address);
                    if (recipient === undefined) {
                      throw new Error("Original responder unavailable for dispatched offer");
                    }
                    const ticket = receipt.grant;
                    if (recipient === null) {
                      return {
                        state: "question" as const,
                        input: turn,
                        respond: (value: Answer) =>
                          command(root, function* () {
                            const snapshot = yield* programs.read(tool, root);
                            if (
                              !snapshot ||
                              snapshot.interaction?.state !== "waiting" ||
                              !matches(snapshot.interaction.grant, grant)
                            ) {
                              throw new Error("Question is no longer open");
                            }
                            const validated = question.response
                              ? yield* runtime.fromPromise(
                                  async () => await question.response!["~standard"].validate(value),
                                )
                              : undefined;
                            if (validated?.issues) {
                              throw new Error("Invalid reply");
                            }
                            yield* delivery.respond(ticket, {
                              ok: true,
                              value: z.json().parse(value),
                            });
                            // Commit the reply before forwarding it. A reconnect can finish either step.
                            const done = yield* delivery.run();
                            if (done.state !== "completed") {
                              throw new Error("Reply not committed");
                            }
                            yield* programs.respond(tool, root, {
                              grant,
                              outcome: { ok: true, value: done.value },
                            });
                          }),
                      };
                    }
                    const value = yield* recipient[receive](offer, turn);
                    yield* delivery.respond(ticket, { ok: true, value: z.json().parse(value) });
                    receipt = yield* delivery.run();
                  }
                  if (receipt.state !== "completed") {
                    throw new Error(`Dispatch did not complete: ${receipt.state}`);
                  }
                  yield* programs.respond(tool, root, {
                    grant,
                    outcome: { ok: true, value: receipt.value },
                  });
                  step = yield* programs.run(tool, root);
                }
                if (step.state !== "completed") {
                  throw new Error(`Program did not complete: ${step.state}`);
                }
                return { state: "completed" as const, value: step.value };
              });
            },
          };
        },
      };
    },
  };
}
