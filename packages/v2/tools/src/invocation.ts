import type { Operation } from "@standard-durability/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  InvocationDriver,
  InvocationDriverMethods,
  InvocationProgram,
  InvocationReply,
  InvocationStep,
  ToolHostMethods,
  ToolInput,
  ToolResult,
} from "./contracts/host.ts";
import { declaredInteraction } from "./interaction-request.ts";
import { InvocationError } from "./invocation-error.ts";

/** Advance an already-admitted invocation once and project its result (including child waits)
 * into an `InvocationStep`. Shared by `host.drive` and stateless protocol adapters. */
export function* advanceInvocationStep<Y, T extends InvocationProgram>(
  host: ToolHostMethods<Y>,
  tool: T,
  execution: string,
): Operation<InvocationStep<ToolResult<T>>, Y> {
  const program = tool.id;
  const result = yield* host.run(tool, execution);
  if (result.state === "completed") {
    return { done: true, state: "completed", value: result.value };
  }
  if (result.state === "cancelled") {
    const base = { done: true as const, state: "cancelled" as const, reason: result.reason };
    return result.failure === undefined ? base : { ...base, failure: result.failure };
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
}

/** Lazy scoped driver acquisition: opens nothing until the first `next()`. */
export function* createInvocationDriver<Y, T extends InvocationProgram>(
  runtime: Runtime<Y>,
  host: ToolHostMethods<Y>,
  tool: T,
  execution: string,
  suppliedInput?: { readonly value: ToolInput<T> },
): Operation<InvocationDriver<ToolResult<T>, Y>, Y> {
  const program = tool.id;
  const target = Object.freeze({ execution, program });
  const instance = `${program}:${execution}:${crypto.randomUUID()}`;
  const owner = runtime.composition.createContext<boolean>(`${instance}:owner`);
  yield* owner.set(true);
  let closed = false;
  let active = false;
  let resolved = false;
  let terminal: InvocationStep<ToolResult<T>> | undefined;
  yield* runtime.composition.ensure(function* () {
    closed = true;
  });
  const driver = runtime.composition.createApi<InvocationDriverMethods<ToolResult<T>, Y>>(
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
        const step = yield* advanceInvocationStep(host, tool, execution);
        if (step.done) {
          terminal = step;
        }
        return step;
      },
    },
  );
  // Guard the dispatch, not its terminal implementation: middleware can
  // suspend on either side of delegation or install a replacement core.
  return {
    ...driver,
    operations: {
      *next(reply?: InvocationReply) {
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
