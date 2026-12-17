import type { Operation, Outcome } from "@standard-durability/core";
import {
  createScopedGuest,
  type LogicalScope,
  type ScopeInstruction,
} from "@sweatpan.ts/execution";
import type {
  ResourceRequest,
  ResourceRef,
  ResourceCommand,
  ReturnTarget,
} from "./resource-contracts.ts";
export type {
  Publication,
  ResourceRequest,
  ResourceJournal,
  ReplyPort,
  ReplyAcceptance,
  ReplyCandidate,
  ReplyTarget,
  ReturnTarget,
} from "./resource-contracts.ts";

export type Instruction = { effect: string; input: unknown } | ScopeInstruction;
type Work<T> = Operation<T, Instruction>;
type Active = () => { scope: LogicalScope; exiting: boolean };
type Destination<I, R, E, W = R> = {
  id: string;
  call(input: I): Work<Outcome<R, E>>;
  // The raw input of the response schema may differ from its resolved result.
  response?:
    | { readonly "~standard": { readonly types?: { readonly input: W } | undefined } }
    | undefined;
};
declare const addressType: unique symbol;
export interface ReturnAddress<W, E> extends ReturnTarget {
  readonly [addressType]: (message: Outcome<W, E>) => Outcome<W, E>;
}
const origin = Symbol("declaration");
interface AllocatedAddress<I, R, W, E> extends ReturnAddress<W, E> {
  readonly [origin]: Destination<I, R, E, W>;
}
interface Deferred<I, R, E, W> extends Work<Outcome<R, E>> {
  readonly address: AllocatedAddress<I, R, W, E>;
}

/** A return route is an ordinary, explicitly installed service on the operative.
 * Sending never installs a route or conveys the authority to deliver. */
export function returnRoute(effect: string) {
  return "return:" + effect;
}

function instruction(
  effect: string,
  resource: ResourceCommand,
  input: unknown = null,
): ResourceRequest {
  return { effect, input, resource };
}

/** Construct inert instruction data. Only a live allocation can originate a
 * request. The operative receives just its serializable return address. */
export function send<W, E>(
  to: ReturnAddress<W, E>,
  message: NoInfer<Outcome<W, E>>,
): {
  effect: string;
  input: { address: ReturnAddress<W, E>; outcome: Outcome<W, E> };
};
export function send<I, R, E, W = R>(
  to: Destination<I, R, E, W>,
  message: {
    request: NoInfer<I>;
    replyTo: AllocatedAddress<NoInfer<I>, NoInfer<R>, NoInfer<W>, NoInfer<E>>;
  },
): ResourceRequest;
export function send(
  to: ReturnTarget | { id: string },
  message: Outcome<unknown, unknown> | { request: unknown; replyTo: ReturnTarget },
) {
  if ("ref" in to) {
    if (!("ok" in message)) {
      throw new Error("Expected a return message");
    }
    const { effect, binding, ref } = to;
    return {
      effect: returnRoute(effect),
      input: { address: { effect, binding, ref }, outcome: message },
    };
  }
  if (
    !("replyTo" in message) ||
    message.replyTo.effect !== to.id ||
    !(origin in message.replyTo) ||
    message.replyTo[origin] !== to
  ) {
    throw new Error("Undeclared or incompatible exchange destination");
  }
  return instruction(
    to.id,
    { kind: "send", binding: message.replyTo.binding, ref: message.replyTo.ref },
    message.request,
  );
}

/** Each invocation constructs a local library. The current owner is selected
 * only when work is advanced, including during replay and nested cleanup. */
function createCommunication(active: Active, binding: string, destinations: readonly object[]) {
  const declared = new Set(destinations);
  function* deferred<I, R, E, W = R>(to: Destination<I, R, E, W>): Work<Deferred<I, R, E, W>> {
    if (!declared.has(to)) {
      throw new Error("Undeclared or incompatible exchange destination");
    }
    const { scope, exiting } = active();
    if (exiting) {
      throw new Error("Resource acquisition needs a live logical owner");
    }
    return yield* scope.critical(function* () {
      const ref = (yield instruction(to.id, { kind: "allocate", binding })) as ResourceRef;
      yield* scope.ensure(function* () {
        yield instruction(to.id, { kind: "release", binding, ref });
      });
      return {
        address: Object.defineProperty({ effect: to.id, binding, ref }, origin, {
          value: to,
        }) as AllocatedAddress<I, R, W, E>,
        *[Symbol.iterator]() {
          const result = (yield instruction(to.id, { kind: "receive", binding, ref })) as {
            outcome: Outcome<R, E>;
          };
          return result.outcome;
        },
      };
    });
  }

  function* exchange<I, R, E, W = R>(
    to: Destination<I, R, E, W>,
    input: NoInfer<I>,
  ): Work<Outcome<R, E>> {
    const owner = active();
    if (owner.exiting) {
      return yield* owner.scope.scoped(() => exchange(to, input));
    }
    const reply = yield* deferred(to);
    yield send(to, { request: input, replyTo: reply.address });
    return yield* reply;
  }
  return { deferred, send, exchange };
}

export type Communication = ReturnType<typeof createCommunication>;
export type { LogicalScope } from "@sweatpan.ts/execution";

export function createProgramGuest<T>(
  binding: string,
  work: (library: Communication, scope: LogicalScope) => Work<T>,
  destinations: readonly object[],
) {
  return createScopedGuest((scope, active) =>
    work(createCommunication(active, binding, destinations), scope),
  );
}
