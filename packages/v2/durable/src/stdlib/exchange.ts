import type { Operation, Outcome } from "@standard-durability/core";
import {
  cellHandle,
  isCellFenced,
  readOnlyCell,
  readRetainedCell,
  retry,
  type CellGuestInstruction,
  type CellLibrary,
  type CellRef,
  type Tx,
} from "../cells.ts";
import { putMailbox, type MailboxSenderRef } from "./mailbox.ts";

/** Portable reply locator for a single published exchange. Conveys no read or release authority. */
declare const exchangeReplyType: unique symbol;

export interface ExchangeReplyRef<W, E, R = W> {
  readonly role: "exchange-reply";
  readonly id: string;
  readonly ref: CellRef;
  readonly [exchangeReplyType]?: (input: [W, R, E]) => [W, R, E];
}

/** Envelope published into a participant/destination inbox when an exchange is submitted. */
export interface ExchangePublication<I, W, E, R = W> {
  readonly id: string;
  readonly effect: string;
  readonly input: I;
  readonly replyTo: ExchangeReplyRef<W, E, R>;
}

/** Result of attempting to resolve a published exchange. */
export type ExchangeReplyResult =
  | { readonly status: "accepted"; readonly receipt: string; readonly duplicate: false }
  | { readonly status: "accepted"; readonly receipt: string; readonly duplicate: true }
  | { readonly status: "conflict"; readonly reason: "conflicting-outcome" }
  | { readonly status: "closed" };

interface ExchangeWinner<W, R, E> {
  readonly raw: Outcome<W, E>;
  readonly resolved: Outcome<R, E>;
  readonly receipt: string;
}

type ExchangeState<I, W, R, E> = {
  readonly id: string;
  readonly effect: string;
  readonly input: I;
  readonly winner?: ExchangeWinner<W, R, E>;
};

/**
 * Active exchange owned by the submitting logical scope.
 * Resolution settles independently of observation; scope exit closes the cell so
 * late *new* replies fail closed while exact duplicate retries still recover their receipt.
 */
export interface PendingExchange<I, W, R, E> {
  readonly id: string;
  readonly publication: ExchangePublication<I, W, E, R>;
  /** Wait inside `atomic` until a reply settles. Can be observed before or after other work. */
  observe(): Tx<Outcome<R, E>>;
}

/**
 * Resolve a published exchange inside `atomic` with exact receipt semantics:
 * - First valid reply commits the winner and returns `{ status: "accepted", duplicate: false }`.
 * - Exact duplicate of the winning raw reply returns `{ status: "accepted", duplicate: true }`
 *   with the same receipt, **even after the owning scope has closed the cell** (lost ack recovery).
 * - A different raw reply returns `{ status: "conflict", reason: "conflicting-outcome" }`,
 *   even after the cell has closed.
 * - If no winner exists and the cell is closed or cancelled/fenced, returns `{ status: "closed" }`.
 */
export function resolveExchange<W, R, E>(
  target: ExchangeReplyRef<W, E, R>,
  raw: Outcome<W, E>,
  options: [W] extends [R]
    ? [R] extends [W]
      ? {
          readonly equals: (left: unknown, right: unknown) => boolean;
          readonly resolve?: (raw: Outcome<W, E>) => Outcome<R, E>;
        }
      : {
          readonly equals: (left: unknown, right: unknown) => boolean;
          readonly resolve: (raw: Outcome<W, E>) => Outcome<R, E>;
        }
    : {
        readonly equals: (left: unknown, right: unknown) => boolean;
        readonly resolve: (raw: Outcome<W, E>) => Outcome<R, E>;
      },
): Tx<ExchangeReplyResult>;
export function resolveExchange<W, R, E>(
  target: ExchangeReplyRef<W, E, R>,
  raw: Outcome<W, E>,
  options: {
    readonly equals: (left: unknown, right: unknown) => boolean;
    readonly resolve?: (raw: Outcome<W, E>) => Outcome<R, E>;
  },
): Tx<ExchangeReplyResult> {
  const cell = cellHandle<ExchangeState<unknown, W, R, E>>(target.ref);
  return (function* () {
    // Check retained winner FIRST so duplicate replies after owner release still recover receipts.
    const retained = yield* readRetainedCell<ExchangeState<unknown, W, R, E>>(target.ref);
    if (retained.id !== target.id) {
      throw new Error(`Exchange locator mismatch: ${target.id}`);
    }
    if (retained.winner) {
      if (options.equals(retained.winner.raw, raw)) {
        return { status: "accepted", receipt: retained.winner.receipt, duplicate: true };
      }
      return { status: "conflict", reason: "conflicting-outcome" };
    }
    if (yield* isCellFenced(target.ref)) {
      return { status: "closed" };
    }
    const state = yield* cell.read();
    const resolved = options.resolve ? options.resolve(raw) : (raw as unknown as Outcome<R, E>);
    const receipt = `receipt:${state.id}`;
    yield* cell.write({
      id: state.id,
      effect: state.effect,
      input: state.input,
      winner: { raw, resolved, receipt },
    });
    return { status: "accepted", receipt, duplicate: false };
  })();
}

/** Observe a settled exchange outcome inside `atomic`; retries while unresolved. */
export function observeExchange<R, E>(ref: CellRef): Tx<Outcome<R, E>> {
  const cell = readOnlyCell<ExchangeState<unknown, unknown, R, E>>(ref);
  return (function* () {
    const state = yield* cell.read();
    if (!state.winner) {
      return yield* retry();
    }
    return state.winner.resolved;
  })();
}

/**
 * Submit an exchange (allocate its scoped state cell and enqueue its publication into `inbox`)
 * without blocking on the reply. The caller may do unrelated work before observing.
 */
export function* submitExchange<I, W, R, E>(
  cells: CellLibrary,
  inbox: MailboxSenderRef<ExchangePublication<I, W, E, R>>,
  effect: string,
  input: I,
): Operation<PendingExchange<I, W, R, E>, CellGuestInstruction> {
  // Omit optional `winner` field so JSON and V8 serializers produce identical replay evidence.
  const cell = yield* cells.createCell<ExchangeState<I, W, R, E>>({
    id: "",
    effect,
    input,
  });
  const id = cell.ref.id;
  const replyTo: ExchangeReplyRef<W, E, R> = Object.freeze({
    role: "exchange-reply" as const,
    id,
    ref: cell.ref,
  });
  const publication: ExchangePublication<I, W, E, R> = Object.freeze({
    id,
    effect,
    input,
    replyTo,
  });

  const published = yield* cells.atomic(
    function* () {
      const current = yield* cell.read();
      yield* cell.write({ id, effect: current.effect, input: current.input });
      return yield* putMailbox(inbox, publication);
    },
    "exchange:submit",
    { effect, input, inbox: inbox.ref, id },
  );

  if (published === "closed") {
    throw new Error(`Exchange inbox is closed: ${effect}`);
  }

  return Object.freeze({
    id,
    publication,
    observe: () => observeExchange<R, E>(cell.ref),
  });
}

/** Convenience submit-then-observe exchange in one scoped call. */
export function* exchange<I, W, R, E>(
  cells: CellLibrary,
  inbox: MailboxSenderRef<ExchangePublication<I, W, E, R>>,
  effect: string,
  input: I,
): Operation<Outcome<R, E>, CellGuestInstruction> {
  const pending = yield* submitExchange<I, W, R, E>(cells, inbox, effect, input);
  return yield* cells.atomic(() => pending.observe(), "exchange:observe", {
    effect,
    id: pending.id,
  });
}
