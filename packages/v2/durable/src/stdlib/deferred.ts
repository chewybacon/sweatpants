import type { Operation } from "@standard-durability/core";
import {
  cellHandle,
  isCellFenced,
  readOnlyCell,
  retry,
  type CellGuestInstruction,
  type CellLibrary,
  type CellRef,
  type Tx,
} from "../cells.ts";

/** Portable locator for resolving a deferred. Conveys no observation or release authority. */
export interface DeferredResolverRef<T> {
  readonly role: "deferred-resolver";
  readonly ref: CellRef;
  readonly _valueType?: (value: T) => void;
}

/** Portable locator for observing a deferred. Conveys no resolution or release authority. */
export interface DeferredObserverRef<T> {
  readonly role: "deferred-observer";
  readonly ref: CellRef;
  readonly _valueType?: () => T;
}

type DeferredState<T> = { readonly settled: false } | { readonly settled: true; readonly value: T };

export type DeferredResolveResult = "resolved" | "already-resolved" | "closed";

export type DeferredObserveResult<T> =
  | { readonly status: "resolved"; readonly value: T }
  | { readonly status: "closed" };

/** Scoped deferred owned by the acquiring logical scope. */
export interface Deferred<T> {
  /** Locator for resolving this deferred (narrow capability: write-once only). */
  readonly resolver: DeferredResolverRef<T>;
  /** Locator for observing this deferred (narrow capability: read-only). */
  readonly observer: DeferredObserverRef<T>;
  /** Wait inside `atomic` until resolved; retries while pending. Throws CellClosedError if closed. */
  receive(): Tx<T>;
  /** Wait inside `atomic` until resolved or closed without throwing on closure. */
  observe(): Tx<DeferredObserveResult<T>>;
  /** Resolve once inside `atomic`; reports "already-resolved" or "closed" when ineligible. */
  resolve(value: T): Tx<DeferredResolveResult>;
}

/** Resolve a deferred by its narrow resolver reference (usable inside guest or fresh transactions). */
export function resolveDeferred<T>(
  target: DeferredResolverRef<T>,
  value: T,
): Tx<DeferredResolveResult> {
  const cell = cellHandle<DeferredState<T>>(target.ref);
  return (function* () {
    if (yield* isCellFenced(target.ref)) {
      return "closed";
    }
    const state = yield* cell.read();
    if (state.settled) {
      return "already-resolved";
    }
    yield* cell.write({ settled: true, value });
    return "resolved";
  })();
}

/** Observe a deferred by its narrow observer reference; retries while pending and open. */
export function observeDeferred<T>(target: DeferredObserverRef<T>): Tx<DeferredObserveResult<T>> {
  const cell = readOnlyCell<DeferredState<T>>(target.ref);
  return (function* () {
    if (yield* cell.closed()) {
      return { status: "closed" };
    }
    const state = yield* cell.read();
    if (!state.settled) {
      if (yield* isCellFenced(target.ref)) {
        return { status: "closed" };
      }
      return yield* retry();
    }
    return { status: "resolved", value: state.value };
  })();
}

/** Receive a deferred's value inside `atomic`; throws CellClosedError if owner closed it. */
export function receiveDeferred<T>(target: DeferredObserverRef<T>): Tx<T> {
  const cell = readOnlyCell<DeferredState<T>>(target.ref);
  return (function* () {
    const state = yield* cell.read();
    if (!state.settled) {
      return yield* retry();
    }
    return state.value;
  })();
}

/**
 * Acquire a single-winner deferred in the active logical scope.
 * Composed entirely from `createCell`, `read`, `write`, `closed`, and `retry`.
 */
export function* createDeferred<T>(
  cells: CellLibrary,
): Operation<Deferred<T>, CellGuestInstruction> {
  const cell = yield* cells.createCell<DeferredState<T>>({ settled: false });
  const resolver: DeferredResolverRef<T> = Object.freeze({
    role: "deferred-resolver" as const,
    ref: cell.ref,
  });
  const observer: DeferredObserverRef<T> = Object.freeze({
    role: "deferred-observer" as const,
    ref: cell.ref,
  });
  return Object.freeze({
    resolver,
    observer,
    receive: () => receiveDeferred(observer),
    observe: () => observeDeferred(observer),
    resolve: (value: T) => resolveDeferred(resolver, value),
  });
}
