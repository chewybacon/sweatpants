import type { Operation } from "@standard-durability/core";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { Guest, Turn } from "@sweatpan.ts/execution";
import {
  limit,
  type PreparedGuest,
  type ProgramLanguage,
  type ProgramResult as Result,
} from "@sweatpan.ts/codemode-runtime/program";

/** Replay reconstructs both counters from the same suspended turns. Never reset a
 * counter at a command boundary or count a retransmitted request as new work. */
type ProgramGuest<Y> = Guest<Result, CapabilityRequest, Y, unknown, string>;
type Budget = { body: number; cleanup: number };
type Saved = { remaining: Budget; vm: unknown };

export function withBudgets<Y>(
  evaluator: PreparedGuest<Y>,
  limits: Budget,
  language: ProgramLanguage,
): PreparedGuest<Y> {
  const checkpoints = evaluator.checkpoints;
  const owned = new WeakMap<ProgramGuest<Y>, () => Operation<Saved | undefined, Y>>();
  function wrap(guest: ProgramGuest<Y>, remaining: Budget, cleanup = false): ProgramGuest<Y> {
    let exhausted = false;
    let suspendedInCleanup = cleanup;
    let cancellation: string | undefined;
    type Step = Turn<Result, CapabilityRequest>;
    function failed(cause = limit): Step {
      return cancellation !== undefined
        ? { kind: "cancelled", reason: cancellation, failure: cause.code }
        : { kind: "completed", value: { state: "failed", diagnostic: cause } };
    }
    function* advance(work: Operation<Step, Y>): Operation<Step, Y> {
      try {
        const turn = yield* work;
        if (turn.kind !== "suspended") {
          return exhausted ? failed() : turn;
        }
        const phase = turn.scope?.phase === "cleanup" ? "cleanup" : "body";
        suspendedInCleanup = phase === "cleanup";
        if (remaining[phase]-- > 0) {
          return turn;
        }
        if (phase === "cleanup") {
          return failed();
        }
        exhausted = true;
        if (!guest.cancel) {
          return failed();
        }
        return yield* advance(guest.cancel("limit"));
      } catch (error) {
        const cause = language.failure(error);
        if (cause) {
          return failed(cause);
        }
        throw error;
      }
    }
    const wrapper: ProgramGuest<Y> = {
      start: () => advance(guest.start()),
      resume: (outcome) => advance(guest.resume(outcome)),
      cancel(reason) {
        cancellation = reason;
        if (!guest.cancel) {
          throw new Error("This guest does not support cancellation");
        }
        // The VM preserves an already suspended protected call. It is not a new exchange.
        return suspendedInCleanup ? guest.cancel(reason) : advance(guest.cancel(reason));
      },
      close: () => guest.close(),
    };
    owned.set(wrapper, function* () {
      if (exhausted || cancellation !== undefined) {
        return undefined;
      }
      if (!checkpoints) {
        return undefined;
      }
      const vm = yield* checkpoints.capture(guest);
      return vm === undefined ? undefined : { vm, remaining: { ...remaining } };
    });
    return wrapper;
  }
  return {
    *acquire() {
      const guest = yield* evaluator.acquire();
      return wrap(guest, { body: limits.body, cleanup: limits.cleanup });
    },
    checkpoints: checkpoints && {
      format: "environment-1:" + checkpoints.format,
      *capture(guest) {
        const capture = owned.get(guest);
        if (capture) {
          return yield* capture();
        }
        return undefined;
      },
      *restore(snapshot) {
        const { vm, remaining } = snapshot as Saved;
        const { guest, turn } = yield* checkpoints.restore(vm);
        return {
          guest: wrap(
            guest,
            { ...remaining },
            turn.kind === "suspended" && turn.scope?.phase === "cleanup",
          ),
          turn,
        };
      },
    },
  };
}
