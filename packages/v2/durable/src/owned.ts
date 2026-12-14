import type { Composition } from "@standard-durability/core";
import type { OwnedJournal, Recovery } from "./contracts.ts";

/** Standard activation may start the stored child before reacquiring its
 * parent. Check that accepted history still yields that exact parent boundary
 * before allowing any new descendant work. No checkpoint can replace it. */
export function* verifyOwner<R, Q, Y>(
  composition: Composition<Y>,
  journal: OwnedJournal<R, Q, unknown, string, unknown, Y>,
  recovery: Recovery<R, Q, Y, unknown, string, unknown>,
  matches: (a: Q, b: Q) => boolean,
) {
  const stored = yield* journal.read();
  if (stored.status !== "running" || !stored.children) {
    return;
  }
  const pending = stored.pending;
  yield* composition.scoped(function* () {
    const { turn, position, program } = yield* recovery.operations.recover({
      history: stored.history,
      cancellation: stored.cancellation,
    });
    if (
      !pending ||
      turn.kind !== "suspended" ||
      position !== pending.sequence ||
      program !== stored.program ||
      position !== stored.frontier.position ||
      !matches(turn.request, pending.request) ||
      turn.scope?.scopeId !== pending.scope?.scopeId ||
      turn.scope?.frameId !== pending.scope?.frameId ||
      turn.scope?.phase !== pending.scope?.phase ||
      turn.scope?.critical !== pending.scope?.critical
    ) {
      throw new Error("Incompatible pending owner");
    }
  });
}
