import type { Runtime } from "@sweatpan.ts/runtime";
import type { Api } from "@standard-durability/core";
import {
  InvocationError,
  type InvocationErrorKind,
  type InvocationProgram,
  type InvocationStep,
  type ToolHostMethods,
  type ToolInput,
  type ToolResult,
} from "@sweatpan.ts/tools";
import type { StandaloneHttpContext, StandaloneView, StandaloneWait } from "./contracts.ts";
import { parseStandaloneAnswer } from "./protocol.ts";

/** This example's HTTP statuses for wire-facing invocation failures. `usage` errors are
 * local programming errors and stay on the 500 path. */
const statuses = {
  "not-found": 404,
  conflict: 409,
  stale: 409,
  invalid: 422,
  forbidden: 403,
} as const satisfies Record<Exclude<InvocationErrorKind, "usage">, number>;

/** Standalone example policy over a configured tool host. The outer route owns
 * authentication. Scoped native interruption is not durable cancellation.
 * POST admits {input}; PUT accepts {target?,grant,outcome} then advances; GET never advances.
 * Waiting views list registered waits across the owned tree, each with its reply target. */
export function createStandaloneHandlers<T extends InvocationProgram, Y>(
  runtime: Runtime<Y>,
  host: Api<ToolHostMethods<Y>, Y>,
  tool: T,
) {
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
    let input: ToolInput<T> | undefined;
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
          input = (data as { input: ToolInput<T> }).input;
        }
      } catch {
        return Response.json({ error: "invalid-command" }, { status: 400 });
      }
    }
    let value: unknown;
    try {
      value = await runtime.start(() =>
        runtime.withSignal(request.signal, function* () {
          let accepted: { receipt: string; duplicate: boolean } | undefined;
          let step: InvocationStep<ToolResult<T>> | undefined;
          if (method === "POST") {
            step = yield* tools.invoke(tool, execution, input!);
          }
          if (method === "PUT") {
            const result = yield* tools.respond(tool, execution, answer!);
            accepted = { receipt: result.receipt, duplicate: result.duplicate };
            if (!result.duplicate) {
              step = yield* tools.run(tool, execution);
            }
          }
          const snapshot = yield* tools.read(tool, execution);
          if (!snapshot) {
            return undefined;
          }
          const base = {
            version: "tool-http/2" as const,
            execution,
            program: snapshot.program,
            questions: snapshot.interactionHistory,
          };
          let view: StandaloneView<ToolResult<T>>;
          if (snapshot.status === "completed") {
            view = { ...base, status: "completed", value: snapshot.value };
          } else if (snapshot.status === "cancelled") {
            view = { ...base, status: "cancelled", reason: snapshot.reason };
          } else {
            // A non-terminal step already carries discovered waits; GET reads them directly.
            const interactions =
              step && !step.done ? step.interactions : yield* tools.interactions(tool, execution);
            const waiting = interactions.map(
              (interaction): StandaloneWait => ({
                target: interaction.target,
                effect: interaction.request.effect,
                input: interaction.request.input,
                grant: interaction.grant,
              }),
            );
            view = waiting.length
              ? { ...base, status: "waiting", waiting }
              : { ...base, status: "running" };
          }
          return accepted ? { ...accepted, view } : view;
        }),
      ).result;
    } catch (error) {
      if (error instanceof InvocationError && error.kind !== "usage") {
        return Response.json(
          { error: error.code, message: error.message, target: error.target },
          { status: statuses[error.kind] },
        );
      }
      throw error;
    }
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
