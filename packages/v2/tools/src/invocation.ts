import type { Operation } from "@standard-durability/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  InvocationDriveOptions,
  InvocationDriver,
  InvocationDriverMethods,
  InvocationProgram,
  InvocationReply,
  InvocationStep,
  ToolHostMethods,
  ToolInput,
  ToolResult,
} from "./contracts/host.ts";
import { InvocationError } from "./invocation-error.ts";

/** Project the result of a retry without acquiring a Guest. The caller can
 * explicitly continue with next() if the original drive never happened. */
export function* inspectInvocation<Y, T extends InvocationProgram>(
  host: ToolHostMethods<Y>,
  tool: T,
  execution: string,
): Operation<InvocationStep<ToolResult<T>>, Y> {
  const snapshot = yield* host.read(tool, execution);
  if (!snapshot) {
    throw new InvocationError("MISSING", { target: { execution, program: tool.id } });
  }
  if (snapshot.status === "completed") {
    return { done: true, state: "completed", value: snapshot.value };
  }
  if (snapshot.status === "cancelled") {
    return { done: true, state: "cancelled", reason: snapshot.reason, failure: snapshot.failure };
  }
  const interactions = yield* host.interactions(tool, execution);
  if (snapshot.occupied) {
    return {
      done: false,
      state: "stopped",
      stop: { state: "yielded", reason: "uncertain-effect" },
      interactions,
    };
  }
  const [first, ...others] = interactions.filter((item) => item.blocking);
  if (first) {
    const child =
      snapshot.children?.find((link) => link.childId === first.target.execution) ??
      (snapshot.children?.length === 1 ? snapshot.children[0] : undefined);
    if (child) {
      return {
        done: false,
        state: "waiting",
        interactions: [first, ...others],
        stop: { state: "child", reason: "waiting", childId: child.childId },
      };
    }
    return { done: false, state: "waiting", interactions: [first, ...others] };
  }
  return {
    done: false,
    state: "stopped",
    stop: { state: "yielded", reason: "accepted-pending" },
    interactions,
  };
}

/** Lazy scoped driver acquisition: opens nothing until the first `next()`. */
export function* createInvocationDriver<Y, T extends InvocationProgram>(
  runtime: Runtime<Y>,
  host: ToolHostMethods<Y>,
  tool: T,
  execution: string,
  resolveOptions?: InvocationDriveOptions<ToolInput<T>>,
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
          yield* host.resolve(tool, execution, resolveOptions);
          resolved = true;
        }
        if (reply) {
          const receipt = yield* host.respond(tool, execution, reply);
          if (receipt.duplicate) {
            return yield* inspectInvocation(host, tool, execution);
          }
        }
        if (terminal) {
          return terminal;
        }
        const step = yield* host.run(tool, execution);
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
