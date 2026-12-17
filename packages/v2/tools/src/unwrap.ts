import type { Operation, Outcome } from "@standard-durability/core";

/** Explicit caller policy, not an installed capability or an execution boundary. */
export function* unwrap<T, E, Y>(operation: Operation<Outcome<T, E>, Y>): Operation<T, Y> {
  const outcome = yield* operation;
  if (!outcome.ok) {
    const error = outcome.error;
    throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
  }
  return outcome.value;
}
