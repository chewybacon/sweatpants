import type { Runtime } from "@sweatpan.ts/runtime";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Api } from "@standard-durability/core";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ToolDefinition, ToolHostMethods } from "@sweatpan.ts/tools";
import type { StandaloneHttpContext, StandaloneView } from "./contracts.ts";
import { parseStandaloneAnswer } from "./protocol.ts";

/** Standalone example policy over a configured tool host. The outer route owns
 * authentication. Scoped native interruption is not durable cancellation.
 * POST admits {input}; PUT accepts {grant,outcome} then advances; GET never advances. */
export function createStandaloneHandlers<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
  Y,
>(runtime: Runtime<Y>, host: Api<ToolHostMethods<Y>, Y>, tool: ToolDefinition<S, D, L, R>) {
  const tools = host.operations;
  async function handle(
    { request, params }: StandaloneHttpContext,
    method: "GET" | "POST" | "PUT",
  ) {
    const execution = params.execution;
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(execution)) {
      return Response.json({ error: "invalid-execution-id" }, { status: 400 });
    }
    const origin = request.headers.get("origin");
    if (method !== "GET" && origin !== null && origin !== new URL(request.url).origin) {
      return Response.json({ error: "foreign-origin" }, { status: 403 });
    }
    let input: StandardSchemaV1.InferInput<S> | undefined;
    let answer: ReturnType<typeof parseStandaloneAnswer> | undefined;
    if (method !== "GET") {
      try {
        const data: unknown = await request.json();
        if (method === "PUT") {
          answer = parseStandaloneAnswer(data);
        } else {
          if (!data || typeof data !== "object" || !Object.hasOwn(data, "input")) {
            throw new Error("Missing input");
          }
          // Public admission validates this wire input against the original schema.
          input = (data as { input: StandardSchemaV1.InferInput<S> }).input;
        }
      } catch {
        return Response.json({ error: "invalid-command" }, { status: 400 });
      }
    }
    const value = await runtime.start(() =>
      runtime.withSignal(request.signal, function* () {
        let accepted: { receipt: string; duplicate: boolean } | undefined;
        if (method === "POST") {
          yield* tools.invoke(tool, execution, input!);
        }
        if (method === "PUT") {
          const result = yield* tools.respond(tool, execution, {
            grant: answer!.grant,
            outcome: answer!.outcome,
          });
          accepted = { receipt: result.entry.receipt, duplicate: result.duplicate };
          yield* tools.run(tool, execution);
        }
        const snapshot = yield* tools.read(tool, execution);
        if (!snapshot) {
          return undefined;
        }
        const base = {
          version: "tool-http/1" as const,
          execution,
          program: snapshot.program,
          questions: snapshot.interactionHistory,
        };
        let view: StandaloneView<R>;
        if (snapshot.status === "completed") {
          view = { ...base, status: "completed", value: snapshot.value };
        } else if (snapshot.status === "cancelled") {
          view = { ...base, status: "cancelled", reason: snapshot.reason };
        } else if (snapshot.pending && snapshot.interaction?.state === "waiting") {
          view = {
            ...base,
            status: "waiting",
            question: {
              effect: snapshot.pending.request.effect,
              input: snapshot.pending.request.input,
              grant: snapshot.interaction.grant,
            },
          };
        } else {
          view = { ...base, status: "running" };
        }
        return accepted ? { ...accepted, view } : view;
      }),
    ).result;
    return value === undefined
      ? Response.json({ error: "not-found" }, { status: 404 })
      : Response.json(value, { headers: { "Cache-Control": "no-store" } });
  }
  return {
    GET: (context: StandaloneHttpContext) => handle(context, "GET"),
    POST: (context: StandaloneHttpContext) => handle(context, "POST"),
    PUT: (context: StandaloneHttpContext) => handle(context, "PUT"),
    ANY: () => new Response(null, { status: 405, headers: { Allow: "GET, POST, PUT" } }),
  };
}
