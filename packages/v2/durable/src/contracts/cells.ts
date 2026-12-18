import type { Operation, Work } from "@standard-durability/core";
import type { ScopeBoundary, ScopeInstruction } from "@sweatpan.ts/execution";
import type { Accepted, JournalPosition, RootCancellation } from "../contracts.ts";

/**
 * Stable durable identity of a cell.
 * A CellRef identifies a cell for authorized read/write handles; ownership and
 * release belong exclusively to the logical scope that created the cell.
 */
export interface CellRef {
  readonly id: string;
}

declare const txBrand: unique symbol;
/** Opaque transactional instruction; only valid inside an atomic transaction. */
export interface TxInstruction {
  readonly [txBrand]: true;
}

/** Transactional computation evaluated against a serializable cell store. */
export type Tx<T> = Operation<T, TxInstruction>;

declare const freshBrand: unique symbol;
declare const freshAuthorityBrand: unique symbol;

/** Marker for values that convey fresh physical authority and must never enter replay history. */
export interface FreshAuthority {
  readonly [freshAuthorityBrand]: "fresh";
}

/** Recursively detect fresh physical authority inside objects, arrays, tuples, Maps, and Sets. */
type ContainsFreshAuthority<T> = [T] extends [never]
  ? false
  : T extends FreshAuthority
    ? true
    : T extends readonly (infer U)[]
      ? ContainsFreshAuthority<U>
      : T extends ReadonlyMap<infer K, infer V>
        ? ContainsFreshAuthority<K> | ContainsFreshAuthority<V>
        : T extends ReadonlySet<infer U>
          ? ContainsFreshAuthority<U>
          : T extends object
            ? { [K in keyof T]: ContainsFreshAuthority<T[K]> }[keyof T]
            : false;

/** Reject values carrying fresh physical authority (even nested) at replay boundaries. */
export type ReplayableResult<T> = true extends ContainsFreshAuthority<T> ? never : T;

/** Branded return type for fresh store operations; never valid inside replayable `atomic`. */
export interface FreshTransactionOperation<T, Y = never> extends Operation<
  FreshTransactionResult<T>,
  Y
> {
  readonly [freshBrand]: true;
}

/** Read-only handle to a durable cell. Never grants mutation or release authority. */
export interface ReadableCell<T> {
  readonly ref: CellRef;
  /** Read the current value inside an atomic transaction. Throws CellClosedError if closed. */
  read(): Tx<T>;
  /** Check whether the cell has been closed; registers an interest if still open. */
  closed(): Tx<boolean>;
}

/** Read-write handle to a durable cell. Release belongs exclusively to the owning scope. */
export interface WritableCell<T> extends ReadableCell<T> {
  /** Stage a write inside an atomic transaction. Throws CellClosedError if closed. */
  write(value: T): Tx<void>;
}

/** Durable guest instructions for cell ownership and transactional decisions. */
export type CellInstruction =
  | { readonly kind: "cell/allocate"; readonly initial: unknown }
  | { readonly kind: "cell/close"; readonly ref: CellRef }
  | {
      readonly kind: "cell/atomic";
      readonly key: string;
      readonly evidence?: unknown;
      readonly run: Work<unknown, TxInstruction>;
    };

/** Portable replay evidence persisted in accepted history (closures never enter storage). */
export type CellRecordRequest =
  | { readonly kind: "cell/allocate"; readonly initial: unknown }
  | { readonly kind: "cell/close"; readonly ref: CellRef }
  | { readonly kind: "cell/atomic"; readonly key: string; readonly evidence?: unknown };

/** Guest instructions for durable cell programs. */
export type CellGuestInstruction = CellInstruction | ScopeInstruction;

/** Library available inside a durable cell guest. */
export interface CellLibrary {
  /** Acquire a cell owned by the active logical scope. Released automatically on scope exit. */
  createCell<T>(initial: T): Operation<WritableCell<T>, CellGuestInstruction>;
  /** Reattach a read-write handle to an existing cell reference without claiming ownership. */
  cell<T>(ref: CellRef): WritableCell<T>;
  /** Reattach a read-only handle to an existing cell reference without claiming ownership. */
  readOnlyCell<T>(ref: CellRef): ReadableCell<T>;
  /**
   * Commit a transactional decision once and record its result in accepted history.
   * Supply a stable `key` (and optional portable `evidence` such as inputs/target refs)
   * so replay verifies that the reconstructed decision matches the accepted one.
   * Fresh physical grants and store transactions cannot be returned or nested here.
   */
  atomic<T>(
    work: () => Tx<T & ReplayableResult<T>> & { readonly [freshBrand]?: never },
    key?: string,
    evidence?: unknown,
  ): Operation<T, CellGuestInstruction>;
  /** Convenience single-step durable read; records the observed value in accepted history. */
  read<T>(cell: ReadableCell<T>): Operation<T, CellGuestInstruction>;
  /** Convenience single-step durable write; commits and records completion in accepted history. */
  write<T>(cell: WritableCell<T>, value: T): Operation<void, CellGuestInstruction>;
}

/** Internal storage row for one cell. */
export interface CellRecord {
  readonly id: string;
  readonly owner?: string | undefined;
  readonly ownerScope?: ScopeBoundary | undefined;
  readonly value: unknown;
  readonly version: number;
  readonly closed: boolean;
  /** True when the owning execution was cancelled while this cell was unprotected. */
  readonly fenced?: boolean | undefined;
}

/** Pending cancellation recorded either at a known boundary or awaiting the next boundary. */
export interface CellCancellationIntent {
  readonly reason: string;
  readonly requestedAtPosition: number;
}

/** Detached snapshot of a durable cell execution. */
export type CellExecutionSnapshot<R = unknown> = {
  readonly id: string;
  readonly program: string;
  readonly input: unknown;
  readonly revision: number;
  readonly frontier: JournalPosition;
  /** Last observed logical scope boundary; preserves active critical-region protection between steps. */
  readonly lastScope?: ScopeBoundary | undefined;
  readonly cancellation?: RootCancellation<CellRecordRequest> | undefined;
  /** Cancellation requested when no boundary was parked yet; applied at the next boundary. */
  readonly cancellationIntent?: CellCancellationIntent | undefined;
} & (
  | {
      readonly status: "eligible";
      readonly pending?:
        | {
            readonly id: string;
            readonly sequence: number;
            readonly request: CellRecordRequest;
            readonly scope?: ScopeBoundary | undefined;
          }
        | undefined;
    }
  | {
      readonly status: "waiting";
      readonly pending: {
        readonly id: string;
        readonly sequence: number;
        readonly request: CellRecordRequest;
        readonly scope?: ScopeBoundary | undefined;
      };
      readonly interests: readonly string[];
    }
  | { readonly status: "completed"; readonly value: R }
  | { readonly status: "cancelled"; readonly reason: string; readonly failure?: string | undefined }
);

/** Transaction-local cell and execution records owned by a storage backend. */
export interface CellStoreRecords {
  getCell(id: string): CellRecord | undefined;
  setCell(record: CellRecord): void;
  listCellsByOwner(executionId: string): readonly CellRecord[];
  getExecution(id: string): CellExecutionSnapshot | undefined;
  setExecution(snapshot: CellExecutionSnapshot): void;
  listWaitingOn(cellId: string): readonly string[];
  listEligible(): readonly string[];
  setInterests(executionId: string, cellIds: readonly string[]): void;
  appendHistory(executionId: string, entry: Accepted<CellRecordRequest, unknown, unknown>): void;
}

/** Synchronous serializable storage backend for cells and durable cell executions. */
export interface CellStoreBackend<Y = never> {
  transact<T>(work: (records: CellStoreRecords) => T): Operation<T, Y>;
  history(
    executionId: string,
    from: number,
    end: number,
    limit: number,
  ): Operation<readonly Accepted<CellRecordRequest, unknown, unknown>[], Y>;
}

/** Outcome of a fresh (non-guest) atomic transaction against the store. */
export type FreshTransactionResult<T> = FreshAuthority &
  (
    | { readonly status: "committed"; readonly value: T; readonly woke: readonly string[] }
    | { readonly status: "retry"; readonly interests: readonly string[] }
  );

/** Outcome of one durable step or full advancement of a cell execution. */
export type CellAdvanceResult<R> =
  | { readonly status: "accepted"; readonly sequence: number }
  | { readonly status: "waiting"; readonly interests: readonly string[] }
  | { readonly status: "completed"; readonly value: R }
  | {
      readonly status: "cancelled";
      readonly reason: string;
      readonly failure?: string | undefined;
    };

/** High-level store for transactional cells and durable executions sharing one authority. */
export interface CellStore<Y = never> {
  /** Allocate a standalone (unowned/external) cell outside a guest scope. */
  allocate<T>(initial: T): Operation<WritableCell<T>, Y>;
  /**
   * Close a standalone (unowned) cell and wake any executions waiting on it.
   * Rejects execution-owned cells; owned cells are released only by their logical scope.
   */
  close(ref: CellRef): Operation<readonly string[], Y>;
  /** Execute a fresh non-guest transaction (e.g. host dispatcher or external resolver). */
  transact<T>(work: Work<T, TxInstruction>): FreshTransactionOperation<T, Y>;
  /** Admit a new execution; idempotent for identical program and input. */
  admit(id: string, program: string, input: unknown): Operation<CellExecutionSnapshot, Y>;
  /** Read current detached execution state. */
  readExecution<R = unknown>(id: string): Operation<CellExecutionSnapshot<R> | undefined, Y>;
  /** Read a page of accepted history for an execution. */
  history(
    id: string,
    from: number,
    end: number,
    limit: number,
  ): Operation<readonly Accepted<CellRecordRequest, unknown, unknown>[], Y>;
  /**
   * Request durable logical cancellation of an execution.
   * Works whether parked, eligible, or freshly admitted; transactionally fences
   * unprotected owned cells immediately while preserving protected critical/cleanup owners.
   */
  cancel(id: string, reason: string): Operation<CellExecutionSnapshot, Y>;
  /** List currently eligible executions ready to advance. */
  eligible(): Operation<readonly string[], Y>;
}
