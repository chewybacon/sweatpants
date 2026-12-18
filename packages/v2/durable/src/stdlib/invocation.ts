import type { Operation, Outcome } from "@standard-durability/core";
import {
  cellHandle,
  isCellFenced,
  markFreshAuthority,
  readOnlyCell,
  readRetainedCell,
  retry,
  type CellGuestInstruction,
  type CellLibrary,
  type CellRef,
  type CellStore,
  type FreshAuthority,
  type FreshTransactionOperation,
  type Tx,
} from "../cells.ts";
import {
  putMailbox,
  takeMailboxOrClosed,
  type MailboxReceiverRef,
  type MailboxSenderRef,
} from "./mailbox.ts";

/**
 * Split-cell external invocation queue entry.
 * Delivery state (queued → claimed → settled) and observed result live in separate cells so
 * claiming an attempt never wakes a caller waiting only on the result.
 */
export interface InvocationQueueEntry<I = unknown> {
  readonly id: string;
  readonly effect: string;
  readonly input: I;
  readonly deliveryRef: CellRef;
  readonly resultRef: CellRef;
}

/** Fresh physical attempt grant issued only by `claimNextInvocation`, never replayed by callers. */
export interface InvocationAttemptGrant<I = unknown> extends FreshAuthority {
  readonly id: string;
  readonly attempt: number;
  readonly effect: string;
  readonly input: I;
  readonly deliveryRef: CellRef;
  readonly resultRef: CellRef;
}

interface InvocationBinding {
  readonly id: string;
  readonly effect: string;
  readonly input: unknown;
  readonly resultRef: CellRef;
}

export type InvocationDeliveryState = InvocationBinding &
  (
    | { readonly status: "queued"; readonly attempt: number }
    | { readonly status: "claimed"; readonly attempt: number }
    | { readonly status: "settled"; readonly attempt: number; readonly receipt: string }
    | { readonly status: "cancelled"; readonly attempt: number; readonly reason: string }
  );

export type InvocationResultState<R, E> =
  | { readonly id: string; readonly settled: false }
  | {
      readonly id: string;
      readonly settled: true;
      readonly outcome: Outcome<R, E>;
      readonly receipt: string;
    };

export type InvocationSettleResult =
  | { readonly status: "settled"; readonly receipt: string; readonly duplicate: false }
  | { readonly status: "settled"; readonly receipt: string; readonly duplicate: true }
  | {
      readonly status: "rejected";
      readonly reason:
        | "stale-attempt"
        | "grant-mismatch"
        | "conflicting-outcome"
        | "cancelled"
        | "closed";
    };

/** Handle returned by `submitInvocation` inside a durable guest. */
export interface PendingInvocation<I, R, E> {
  readonly id: string;
  readonly entry: InvocationQueueEntry<I>;
  /** Wait inside `atomic` on ONLY the result cell (unaffected by claims). */
  observe(): Tx<Outcome<R, E>>;
  /** Read current delivery status inside `atomic` (for diagnostics / reconciliation). */
  deliveryStatus(): Tx<InvocationDeliveryState | "closed">;
}

/**
 * Submit an external invocation from a durable guest:
 * 1. Allocates two scoped cells (`delivery` bound to target/input/resultRef, and `result` bound to id).
 * 2. Enqueues their refs into the shared work queue in one atomic transaction.
 * 3. Returns immediately so the caller can observe now or after unrelated work.
 *
 * When the owning logical scope exits or cancels, both cells are fenced/closed automatically.
 * Late *new* settlement fails closed; exact duplicate retries against a settled winner still recover
 * their receipt from retained cell state.
 */
export function* submitInvocation<I, R, E>(
  cells: CellLibrary,
  queue: MailboxSenderRef<InvocationQueueEntry<I>>,
  effect: string,
  input: I,
): Operation<PendingInvocation<I, R, E>, CellGuestInstruction> {
  const result = yield* cells.createCell<InvocationResultState<R, E>>({
    id: "",
    settled: false,
  });
  const delivery = yield* cells.createCell<InvocationDeliveryState>({
    id: "",
    effect,
    input,
    resultRef: result.ref,
    status: "queued",
    attempt: 0,
  });
  const id = delivery.ref.id;
  const entry: InvocationQueueEntry<I> = Object.freeze({
    id,
    effect,
    input,
    deliveryRef: delivery.ref,
    resultRef: result.ref,
  });

  const enqueued = yield* cells.atomic(
    function* () {
      const currentDelivery = yield* delivery.read();
      yield* delivery.write({ ...currentDelivery, id });
      const currentResult = yield* result.read();
      yield* result.write({ ...currentResult, id });
      return yield* putMailbox(queue, entry);
    },
    "invocation:submit",
    { effect, input, queue: queue.ref, id, resultRef: result.ref },
  );
  if (enqueued === "closed") {
    throw new Error(`Invocation queue is closed: ${effect}`);
  }

  return Object.freeze({
    id,
    entry,
    observe: () => observeInvocation<R, E>(result.ref),
    deliveryStatus: () => readInvocationDelivery(delivery.ref),
  });
}

/**
 * Observe ONLY the result cell inside `atomic`.
 * Because this never reads `deliveryRef`, physical claiming will not wake the caller.
 */
export function observeInvocation<R, E>(resultRef: CellRef): Tx<Outcome<R, E>> {
  const cell = readOnlyCell<InvocationResultState<R, E>>(resultRef);
  return (function* () {
    const state = yield* cell.read();
    if (!state.settled) {
      return yield* retry();
    }
    return state.outcome;
  })();
}

/** Inspect delivery state (open or closed) without claiming or mutating it. */
export function readInvocationDelivery(
  deliveryRef: CellRef,
): Tx<InvocationDeliveryState | "closed"> {
  const cell = readOnlyCell<InvocationDeliveryState>(deliveryRef);
  return (function* () {
    if (yield* cell.closed()) {
      return "closed";
    }
    return yield* cell.read();
  })();
}

/**
 * Fresh physical dispatcher operation: claim the next available queued invocation and mint a
 * fresh attempt grant. Runs exclusively via `store.transact(...)` (never inside a replayable
 * guest `cells.atomic(...)`), so a historical grant can never be replayed as fresh permission.
 *
 * Skips entries whose owner already closed or was cancelled/fenced before claim.
 */
export function claimNextInvocation<I, Y>(
  store: CellStore<Y>,
  queue: MailboxReceiverRef<InvocationQueueEntry<I>>,
): FreshTransactionOperation<InvocationAttemptGrant<I> | undefined, Y> {
  const op = (function* () {
    const res = yield* store.transact(function* () {
      const taken = yield* takeMailboxOrClosed(queue);
      if (taken.status === "closed") {
        return undefined;
      }
      const entry = taken.value;
      if ((yield* isCellFenced(entry.deliveryRef)) || (yield* isCellFenced(entry.resultRef))) {
        return undefined;
      }
      const delivery = cellHandle<InvocationDeliveryState>(entry.deliveryRef);
      const state = yield* delivery.read();
      if (
        state.status !== "queued" ||
        state.id !== entry.id ||
        state.resultRef.id !== entry.resultRef.id
      ) {
        return undefined;
      }
      const attempt = state.attempt + 1;
      yield* delivery.write({
        id: state.id,
        effect: state.effect,
        input: state.input,
        resultRef: state.resultRef,
        status: "claimed",
        attempt,
      });
      // Construct grant strictly from authoritative delivery cell state, never untrusted queue payload.
      return Object.freeze({
        id: state.id,
        attempt,
        effect: state.effect,
        input: state.input as I,
        deliveryRef: entry.deliveryRef,
        resultRef: state.resultRef,
      }) as unknown as InvocationAttemptGrant<I>;
    });
    if (res.status === "committed" && res.value) {
      markFreshAuthority(Object.freeze(res.value));
    }
    return markFreshAuthority(res);
  })();
  return op as unknown as FreshTransactionOperation<InvocationAttemptGrant<I> | undefined, Y>;
}

function matchesGrantBinding<I>(
  grant: InvocationAttemptGrant<I>,
  deliveryState: InvocationDeliveryState,
  resultState: InvocationResultState<unknown, unknown>,
  equals: (left: unknown, right: unknown) => boolean,
): boolean {
  return (
    deliveryState.id === grant.id &&
    deliveryState.effect === grant.effect &&
    deliveryState.resultRef.id === grant.resultRef.id &&
    resultState.id === grant.id &&
    equals(deliveryState.input, grant.input)
  );
}

/**
 * Physical dispatcher operation: settle a claimed attempt with its observed outcome.
 * Verifies exact invocation identity (`id`, `effect`, `input`, `resultRef`, `attempt`)
 * before committing or acknowledging a duplicate receipt:
 * - Cross-wired or mismatched grant fields fail with `"grant-mismatch"`.
 * - Equal re-settlement recovers the exact receipt (`duplicate: true`), even after the
 *   owning scope has closed the cells (lost journal acknowledgement recovery).
 * - Conflicting outcomes are rejected (`"conflicting-outcome"`).
 * - Unsettled attempts whose owner closed or was cancelled/fenced fail closed (`"closed"`).
 */
export function settleInvocation<I, R, E>(
  grant: InvocationAttemptGrant<I>,
  outcome: Outcome<R, E>,
  options: { readonly equals: (left: unknown, right: unknown) => boolean },
): Tx<InvocationSettleResult> {
  const delivery = cellHandle<InvocationDeliveryState>(grant.deliveryRef);
  const result = cellHandle<InvocationResultState<R, E>>(grant.resultRef);
  return (function* () {
    const retainedDelivery = yield* readRetainedCell<InvocationDeliveryState>(grant.deliveryRef);
    const retainedResult = yield* readRetainedCell<InvocationResultState<R, E>>(grant.resultRef);

    if (!matchesGrantBinding(grant, retainedDelivery, retainedResult, options.equals)) {
      return { status: "rejected", reason: "grant-mismatch" };
    }

    // Check already-settled winner BEFORE closure so lost acks recover exact receipts.
    if (retainedDelivery.status === "settled") {
      if (retainedDelivery.attempt !== grant.attempt) {
        return { status: "rejected", reason: "stale-attempt" };
      }
      if (retainedResult.settled && options.equals(retainedResult.outcome, outcome)) {
        return { status: "settled", receipt: retainedResult.receipt, duplicate: true };
      }
      return { status: "rejected", reason: "conflicting-outcome" };
    }

    if ((yield* isCellFenced(grant.deliveryRef)) || (yield* isCellFenced(grant.resultRef))) {
      return { status: "rejected", reason: "closed" };
    }

    const deliveryState = yield* delivery.read();
    if (deliveryState.status === "cancelled") {
      return { status: "rejected", reason: "cancelled" };
    }
    if (deliveryState.status !== "claimed" || deliveryState.attempt !== grant.attempt) {
      return { status: "rejected", reason: "stale-attempt" };
    }
    const receipt = `attempt:${grant.id}:${grant.attempt}`;
    yield* delivery.write({
      id: deliveryState.id,
      effect: deliveryState.effect,
      input: deliveryState.input,
      resultRef: deliveryState.resultRef,
      status: "settled",
      attempt: grant.attempt,
      receipt,
    });
    yield* result.write({
      id: deliveryState.id,
      settled: true,
      outcome,
      receipt,
    });
    return { status: "settled", receipt, duplicate: false };
  })();
}

/** Convenience submit-then-observe external invocation inside a durable guest. */
export function* invokeExternal<I, R, E>(
  cells: CellLibrary,
  queue: MailboxSenderRef<InvocationQueueEntry<I>>,
  effect: string,
  input: I,
): Operation<Outcome<R, E>, CellGuestInstruction> {
  const pending = yield* submitInvocation<I, R, E>(cells, queue, effect, input);
  return yield* cells.atomic(() => pending.observe(), "invocation:observe", {
    effect,
    id: pending.id,
  });
}
