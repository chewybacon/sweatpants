import type { Operation } from "@standard-durability/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  InvocationAdmissionMode,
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

/** Lazy scoped driver acquisition: opens nothing until the first `next()`. */
export function* createInvocationDriver<Y, T extends InvocationProgram>(
  runtime: Runtime<Y>,
  host: ToolHostMethods<Y>,
  tool: T,
  execution: string,
  resolveOptions?: {
    readonly input?: { readonly value: ToolInput<T> };
    readonly mode?: InvocationAdmissionMode;
  },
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
          yield* host.respond(tool, execution, reply);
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
