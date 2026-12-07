import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation } from "@standard-durability/core";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  InvocationDriver,
  ToolHostMethods,
  ToolDefinition,
  InvocationDriverMethods,
  InvocationStep,
  InvocationReply,
} from "./contracts.ts";
import { declaredInteraction, snapshotReply } from "./interaction-request.ts";
import { InvocationError } from "./invocation-error.ts";

/** Lazy scoped driver acquisition: opens nothing until the first `next()`. */
export function* createInvocationDriver<
  Y,
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
>(
  runtime: Runtime<Y>,
  host: ToolHostMethods<Y>,
  tool: ToolDefinition<S, D, L, R>,
  execution: string,
  suppliedInput?: { readonly value: StandardSchemaV1.InferInput<S> },
): Operation<InvocationDriver<R, Y>, Y> {
  const program = tool.id;
  const target = Object.freeze({ execution, program });
  const instance = `${program}:${execution}:${crypto.randomUUID()}`;
  const owner = runtime.composition.createContext<boolean>(`${instance}:owner`);
  yield* owner.set(true);
  let closed = false;
  let active = false;
  let resolved = false;
  let terminal: InvocationStep<R> | undefined;
  yield* runtime.composition.ensure(function* () {
    closed = true;
  });
  const driver = runtime.composition.createApi<InvocationDriverMethods<R, Y>>(
    `${instance}:driver`,
    {
      *next(reply) {
        if (!resolved) {
          yield* host.resolve(
            tool,
            execution,
            suppliedInput ? { input: suppliedInput } : undefined,
          );
          resolved = true;
        }
        if (reply) {
          yield* host.respond(tool, execution, reply);
        }
        if (terminal) {
          return terminal;
        }
        const result = yield* host.run(tool, execution);
        if (result.state === "completed") {
          terminal = { done: true, state: "completed", value: result.value };
          return terminal;
        }
        if (result.state === "cancelled") {
          const base = { done: true as const, state: "cancelled" as const, reason: result.reason };
          terminal = result.failure === undefined ? base : { ...base, failure: result.failure };
          return terminal;
        }
        if (result.state === "waiting") {
          const { request } = declaredInteraction(program, tool, result.pending.request);
          return {
            done: false,
            state: "waiting",
            interactions: [
              {
                target: { execution, program },
                grant: result.grant,
                request,
              },
            ],
          };
        }
        const interactions =
          result.state === "child" || result.state === "yielded"
            ? yield* host.interactions(tool, execution)
            : [];
        if (result.state === "child" && result.reason === "waiting" && interactions.length > 0) {
          return {
            done: false,
            state: "waiting",
            stop: { state: "child", childId: result.childId, reason: "waiting" },
            interactions: [interactions[0]!, ...interactions.slice(1)],
          };
        }
        return {
          done: false,
          state: "stopped",
          stop: result,
          interactions,
        };
      },
    },
  );
  // Guard the dispatch, not its terminal implementation: middleware can
  // suspend on either side of delegation or install a replacement core.
  return {
    ...driver,
    operations: {
      *next(input?: InvocationReply) {
        const reply = input && snapshotReply(input, target);
        if (closed) {
          throw new InvocationError("DRIVER_CLOSED", { target });
        }
        if (active) {
          throw new InvocationError("CONCURRENT_STEP", { target });
        }
        active = true;
        try {
          if (!(yield* owner.get())) {
            throw new InvocationError("DRIVER_CLOSED", { target });
          }
          return yield* driver.operations.next(reply);
        } finally {
          active = false;
        }
      },
    },
  };
}
