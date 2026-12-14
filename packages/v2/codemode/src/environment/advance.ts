import type { Operation } from "@standard-durability/core";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import { portable } from "@sweatpan.ts/core/portable";
import { refusal } from "@sweatpan.ts/codemode-runtime/program";
import {
  createCheckpointMiddleware,
  createRecovery,
  type AcceptedHistory,
} from "@sweatpan.ts/durable";
import { verifyOwner } from "@sweatpan.ts/durable/owned";
import {
  createHosting,
  installGuestRetention,
  type ChildHostingResult,
} from "@sweatpan.ts/hosting";
import type { Catalog } from "./catalog.ts";
import { withBudgets } from "./guest.ts";
import {
  Fault,
  diagnostic,
  incompatible,
  type Access,
  type Admission,
  type Environment,
  type Journal,
  type Options,
  type Result,
} from "./types.ts";

export function* advance<Y>(
  { runtime, functions, hash, same }: Environment<Y>,
  journal: Journal<Y>,
  program: string,
  admitted: Admission,
  catalog: Catalog,
  access: Access,
  { language }: Options,
) {
  const prepared = yield* catalog.bindings.prepare(runtime, admitted.source, admitted.input);
  const guest = withBudgets(prepared, catalog.profile.limits, language);
  const recovery = createRecovery<Result, CapabilityRequest, Y, unknown, string>(
    runtime.composition,
    {
      name: "program-recovery",
      program,
      matches: same,
      acquire: guest.acquire,
    },
  );
  yield* verifyOwner(runtime.composition, journal, recovery, same);
  if (guest.checkpoints) {
    // Checkpoints accelerate replay. Bind the bytes and remaining allowances to
    // this exact run and history prefix, not just a source or a sequence number.
    function* digest(
      history: AcceptedHistory<CapabilityRequest, unknown, string, Y>,
      position: number,
      state: unknown,
    ) {
      let prefix = hash([journal.id, admitted]);
      for (let i = 0; i < position; i++) {
        const entry = yield* history.at(i);
        if (!entry || entry.sequence !== i) {
          throw new Fault("host-error", incompatible);
        }
        prefix = hash([prefix, entry]);
      }
      return hash([prefix, state]);
    }
    const checkpoints = createCheckpointMiddleware({
      program,
      adapter: guest.checkpoints,
      execution: recovery.execution,
      matches: same,
    });
    yield* recovery.around({
      *checkpoint(args, next) {
        const saved = yield* checkpoints.checkpoint!(args, next);
        if (!saved) {
          return undefined;
        }
        const { history } = yield* journal.read();
        const checksum = yield* digest(history, saved.position, saved.state);
        return { ...saved, state: { checksum, value: saved.state } };
      },
      *recover([plan], next) {
        const saved = plan.checkpoint;
        const state = saved?.state as { checksum?: string; value?: unknown } | undefined;
        if (
          !saved ||
          !state?.checksum ||
          saved.position > plan.history.end.position ||
          state.checksum !== (yield* digest(plan.history, saved.position, state.value))
        ) {
          return yield* next({ ...plan, checkpoint: undefined });
        }
        return yield* checkpoints.recover!(
          [{ ...plan, checkpoint: { ...saved, state: state.value } }],
          next,
        );
      },
    });
  }
  const host = createHosting(runtime.composition, {
    name: "program",
    journal,
    recovery: recovery.operations,
    attempts: journal.attempts,
    handle(): never {
      throw new Error("Unrouted program request");
    },
  });
  yield* installGuestRetention(runtime.composition, host, recovery, journal);
  yield* host.around({
    *child([pending]) {
      const { effect: name, input } = pending.request;
      function* reply(value: unknown): Operation<ChildHostingResult, Y> {
        yield* journal.accept(pending.id, { ok: true, value });
        return { state: "reactivate" };
      }
      function* route(): Operation<ChildHostingResult, Y> {
        const stored = yield* journal.read();
        if (stored.status !== "running" || stored.pending?.id !== pending.id) {
          throw new Error("Stale boundary");
        }
        if (name === "discover" || name === "describe") {
          if (!access.can("catalog")) {
            return yield* reply(refusal("access-denied"));
          }
          try {
            const result = { ok: true, value: catalog[name](input) };
            return yield* reply(portable(result) ? result : refusal("invalid-result"));
          } catch (error) {
            if (error instanceof Fault) {
              return yield* reply(refusal(error.diagnostic.code));
            }
            throw error;
          }
        }
        const binding = catalog.lookup(name);
        if (!binding || !access.can("call", name)) {
          if (stored.children) {
            throw new Error("Cannot resume denied child");
          }
          return yield* reply(refusal(name ? "access-denied" : "invalid-arguments"));
        }

        const result = yield* functions.invoke(
          journal,
          pending,
          binding,
          (effect) => {
            if (
              !access.can("call", name) ||
              !access.can("visible", name) ||
              !access.can("effect", effect)
            ) {
              throw new Fault(
                "forbidden",
                diagnostic("access-denied", "An effect is no longer available."),
              );
            }
          },
          admitted.routing === undefined,
        );
        if (!result) {
          return yield* reply(refusal("invalid-arguments"));
        }
        return result;
      }
      return { id: pending.id, run: route };
    },
  });
  return yield* host.operations.run();
}
