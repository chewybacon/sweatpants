import type { Operation } from "@standard-durability/core";
import {
  TransactionDomainError,
  cellHandle,
  isCellFenced,
  readOnlyCell,
  registerTransactionDomainError,
  retry,
  type CellGuestInstruction,
  type CellLibrary,
  type CellRef,
  type Tx,
} from "../cells.ts";

/** Portable error code raised when `takeMailbox` reads from a drained, logically closed mailbox. */
export const MAILBOX_CLOSED_CODE = "mailbox-closed";

/** Raised inside `atomic` when taking from an empty, logically closed mailbox (replayable). */
export class MailboxClosedError extends TransactionDomainError {
  readonly ref: CellRef;
  constructor(ref: CellRef) {
    super(MAILBOX_CLOSED_CODE, `Mailbox is closed: ${ref.id}`, ref);
    this.name = "MailboxClosedError";
    this.ref = ref;
  }
}

registerTransactionDomainError(
  MAILBOX_CLOSED_CODE,
  (_message, detail) => new MailboxClosedError(detail as CellRef),
);

/** Portable locator for sending into a mailbox. Conveys no receive or release authority. */
export interface MailboxSenderRef<T> {
  readonly role: "mailbox-sender";
  readonly ref: CellRef;
  readonly _itemType?: (item: T) => void;
}

/** Portable locator for receiving from a mailbox. Conveys no send or release authority. */
export interface MailboxReceiverRef<T> {
  readonly role: "mailbox-receiver";
  readonly ref: CellRef;
  readonly _itemType?: () => T;
}

type MailboxState<T> = {
  readonly items: readonly T[];
  readonly closed: boolean;
};

export type MailboxPutResult = "sent" | "closed";

export type MailboxTakeResult<T> =
  | { readonly status: "item"; readonly value: T }
  | { readonly status: "closed" };

/** Scoped FIFO mailbox owned by the acquiring logical scope. */
export interface Mailbox<T> {
  readonly sender: MailboxSenderRef<T>;
  readonly receiver: MailboxReceiverRef<T>;
  /** Enqueue one item inside `atomic`. Returns "closed" if mailbox or owning cell is closed. */
  put(item: T): Tx<MailboxPutResult>;
  /**
   * Dequeue one item inside `atomic`; retries while open and empty.
   * Throws `MailboxClosedError` if drained & logically closed, or `CellClosedError` if scope-closed.
   */
  take(): Tx<T>;
  /** Dequeue one item or observe logical/scope closure without throwing. */
  takeOrClosed(): Tx<MailboxTakeResult<T>>;
  /** Non-destructively inspect the next item without removing it. */
  peek(): Tx<T | undefined>;
  /** Logically close the mailbox while allowing buffered items to drain. */
  close(): Tx<void>;
}

/** Append an item to a mailbox inside `atomic`. */
export function putMailbox<T>(target: MailboxSenderRef<T>, item: T): Tx<MailboxPutResult> {
  const cell = cellHandle<MailboxState<T>>(target.ref);
  return (function* () {
    if (yield* isCellFenced(target.ref)) {
      return "closed";
    }
    const state = yield* cell.read();
    if (state.closed) {
      return "closed";
    }
    yield* cell.write({ items: [...state.items, item], closed: false });
    return "sent";
  })();
}

/**
 * Take the oldest item from a mailbox inside `atomic`; retries when empty and still open.
 * Throws replayable `MailboxClosedError` when logically closed and drained, or `CellClosedError`
 * if the owning cell was released.
 */
export function takeMailbox<T>(target: MailboxReceiverRef<T>): Tx<T> {
  const cell = cellHandle<MailboxState<T>>(target.ref);
  return (function* () {
    const state = yield* cell.read();
    if (state.items.length === 0) {
      if (state.closed) {
        throw new MailboxClosedError(target.ref);
      }
      return yield* retry();
    }
    const [head, ...rest] = state.items;
    yield* cell.write({ items: rest, closed: state.closed });
    return head;
  })();
}

/** Take the oldest item, retry while open & empty, or return `{ status: "closed" }` when drained and closed. */
export function takeMailboxOrClosed<T>(target: MailboxReceiverRef<T>): Tx<MailboxTakeResult<T>> {
  const cell = cellHandle<MailboxState<T>>(target.ref);
  return (function* () {
    if (yield* cell.closed()) {
      return { status: "closed" };
    }
    const state = yield* cell.read();
    if (state.items.length === 0) {
      if (state.closed) {
        return { status: "closed" };
      }
      return yield* retry();
    }
    const [head, ...rest] = state.items;
    yield* cell.write({ items: rest, closed: state.closed });
    return { status: "item", value: head };
  })();
}

/** Peek at the front item without consuming it. */
export function peekMailbox<T>(target: MailboxReceiverRef<T>): Tx<T | undefined> {
  const cell = readOnlyCell<MailboxState<T>>(target.ref);
  return (function* () {
    if (yield* cell.closed()) {
      return undefined;
    }
    const state = yield* cell.read();
    return state.items[0];
  })();
}

/** Mark a mailbox logically closed so no further sends succeed while existing items can still drain. */
export function closeMailbox<T>(target: MailboxSenderRef<T>): Tx<void> {
  const cell = cellHandle<MailboxState<T>>(target.ref);
  return (function* () {
    if (yield* cell.closed()) {
      return;
    }
    const state = yield* cell.read();
    if (!state.closed) {
      yield* cell.write({ items: state.items, closed: true });
    }
  })();
}

/**
 * Acquire a FIFO mailbox in the active logical scope.
 * Composed entirely from `createCell`, `read`, `write`, `closed`, and `retry`.
 */
export function* createMailbox<T>(
  cells: CellLibrary,
  initial: readonly T[] = [],
): Operation<Mailbox<T>, CellGuestInstruction> {
  const cell = yield* cells.createCell<MailboxState<T>>({
    items: [...initial],
    closed: false,
  });
  const sender: MailboxSenderRef<T> = Object.freeze({
    role: "mailbox-sender" as const,
    ref: cell.ref,
  });
  const receiver: MailboxReceiverRef<T> = Object.freeze({
    role: "mailbox-receiver" as const,
    ref: cell.ref,
  });
  return Object.freeze({
    sender,
    receiver,
    put: (item: T) => putMailbox(sender, item),
    take: () => takeMailbox(receiver),
    takeOrClosed: () => takeMailboxOrClosed(receiver),
    peek: () => peekMailbox(receiver),
    close: () => closeMailbox(sender),
  });
}
