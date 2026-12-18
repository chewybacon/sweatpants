import type { Composition, Operation, Outcome, Work } from "@standard-durability/core";
import {
  createScopedGuest,
  type Guest,
  type LogicalScope,
  type ScopeBoundary,
  type Turn,
} from "@sweatpan.ts/execution";
import { JournalConflict } from "./conflict.ts";
import type { Accepted, AcceptedHistory } from "./contracts.ts";
import type {
  CellAdvanceResult,
  CellExecutionSnapshot,
  CellGuestInstruction,
  CellInstruction,
  CellLibrary,
  CellRecord,
  CellRecordRequest,
  CellRef,
  CellStore,
  CellStoreBackend,
  CellStoreRecords,
  FreshTransactionOperation,
  FreshTransactionResult,
  ReadableCell,
  Tx,
  TxInstruction,
  WritableCell,
} from "./contracts/cells.ts";
import { createRecovery } from "./recovery.ts";
import { sameScope } from "./recovery-history.ts";

export type {
  CellAdvanceResult,
  CellCancellationIntent,
  CellExecutionSnapshot,
  CellGuestInstruction,
  CellInstruction,
  CellLibrary,
  CellRecord,
  CellRecordRequest,
  CellRef,
  CellStore,
  CellStoreBackend,
  CellStoreRecords,
  FreshAuthority,
  FreshTransactionOperation,
  FreshTransactionResult,
  ReadableCell,
  Tx,
  TxInstruction,
  WritableCell,
} from "./contracts/cells.ts";

/** Raised when a transaction attempts to read or write a closed cell. */
export class CellClosedError extends Error {
  readonly ref: CellRef;
  constructor(ref: CellRef, message = `Cell is closed: ${ref.id}`) {
    super(message);
    this.name = "CellClosedError";
    this.ref = ref;
  }
}

/** Raised when retry() is yielded with an empty read set (cannot ever be woken). */
export class EmptyRetryError extends Error {
  constructor(message = "Cannot retry a transaction that read no cells") {
    super(message);
    this.name = "EmptyRetryError";
  }
}

/**
 * Base class for portable domain errors thrown inside `atomic(...)` that should be
 * accepted as durable failure outcomes and reconstructed across replay (so guests
 * can catch them and run cleanup rather than crashing advancement).
 */
export class TransactionDomainError extends Error {
  readonly code: string;
  readonly detail: unknown;
  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "TransactionDomainError";
    this.code = code;
    this.detail = detail;
  }
}

type DomainErrorReviver = (message: string, detail: unknown) => TransactionDomainError;
const domainErrorRevivers = new Map<string, DomainErrorReviver>();

/** Register a subclass constructor so replay preserves `instanceof` for domain errors. */
export function registerTransactionDomainError(code: string, revive: DomainErrorReviver): void {
  domainErrorRevivers.set(code, revive);
}

type TxCommand =
  | { readonly kind: "read"; readonly ref: CellRef }
  | { readonly kind: "read-retained"; readonly ref: CellRef }
  | { readonly kind: "write"; readonly ref: CellRef; readonly value: unknown }
  | { readonly kind: "closed"; readonly ref: CellRef }
  | { readonly kind: "fenced"; readonly ref: CellRef }
  | { readonly kind: "retry" }
  | {
      readonly kind: "orElse";
      readonly left: Work<unknown, TxInstruction>;
      readonly right: Work<unknown, TxInstruction>;
    };

// Private recognition table prevents forged or foreign instructions from crossing layers.
const txCommands = new WeakMap<object, TxCommand>();
// Internal backend association keeps CellStoreBackend off the public CellStore interface.
const storeBackends = new WeakMap<object, CellStoreBackend<unknown>>();
// Runtime registry of fresh physical authority objects (e.g. attempt grants, fresh results).
const freshAuthorityObjects = new WeakSet();
// Reentrancy guard prevents nesting fresh store transactions inside replayable `evaluateTx`.
let txEvaluationDepth = 0;

/**
 * Mark an object as carrying fresh physical authority so it can never enter durable
 * accepted history or cell storage (even when wrapped inside another object/array/Map/Set).
 */
export function markFreshAuthority<T extends object>(value: T): T {
  freshAuthorityObjects.add(value);
  return value;
}

/** Recursively verify that a value contains no fresh physical authority objects. */
export function assertNoFreshAuthority(value: unknown, seen = new Set<object>()): void {
  if (typeof value !== "object" || value === null) {
    return;
  }
  if (freshAuthorityObjects.has(value)) {
    throw new Error("Fresh physical authority cannot be persisted in durable history or cells");
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoFreshAuthority(item, seen);
    }
    return;
  }
  if (value instanceof Map) {
    for (const [k, v] of value) {
      assertNoFreshAuthority(k, seen);
      assertNoFreshAuthority(v, seen);
    }
    return;
  }
  if (value instanceof Set) {
    for (const item of value) {
      assertNoFreshAuthority(item, seen);
    }
    return;
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return;
  }
  // Traverse all own properties (including non-enumerable ones like Error.cause and AggregateError.errors).
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) {
      continue;
    }
    if ("value" in descriptor) {
      assertNoFreshAuthority(descriptor.value, seen);
    } else if (descriptor.get) {
      assertNoFreshAuthority(Reflect.get(value, key), seen);
    }
  }
}

function getBackend<Y>(store: CellStore<Y>): CellStoreBackend<Y> {
  const found = storeBackends.get(store);
  if (!found) {
    throw new Error("CellStore was not created by createCellStore");
  }
  return found as CellStoreBackend<Y>;
}

function txInstruction(command: TxCommand): TxInstruction {
  const token = {} as TxInstruction;
  txCommands.set(token, command);
  return token;
}

/**
 * Internal helper for stdlib receipt recovery: reads a cell's retained value even after
 * the cell has been closed (never permits writes or resurrects the cell).
 */
export function readRetainedCell<T>(ref: CellRef): Tx<T> {
  const frozenRef: CellRef = Object.freeze({ id: ref.id });
  return (function* () {
    return (yield txInstruction({ kind: "read-retained", ref: frozenRef })) as T;
  })();
}

/**
 * Internal helper for stdlib cancellation fencing: returns true when the cell is closed
 * OR its owning execution has already been cancelled while the cell was unprotected.
 */
export function isCellFenced(ref: CellRef): Tx<boolean> {
  const frozenRef: CellRef = Object.freeze({ id: ref.id });
  return (function* () {
    return (yield txInstruction({ kind: "fenced", ref: frozenRef })) as boolean;
  })();
}

/** Abort the current transactional branch and wait until any read cell changes or closes. */
export function* retry(): Tx<never> {
  yield txInstruction({ kind: "retry" });
  throw new Error("Unreachable: retry never resumes");
}

/**
 * Try `left`. If `left` calls `retry()`, discard its staged writes, retain its read set,
 * and try `right`. If `right` also retries, the caller waits on the union of both read sets.
 * If either branch commits or throws a catchable error, its read set is preserved in the
 * enclosing transaction so an outer `retry()` still depends on cells read by that branch.
 */
export function* orElse<A, B>(
  left: Work<A, TxInstruction>,
  right: Work<B, TxInstruction>,
): Tx<A | B> {
  return (yield txInstruction({ kind: "orElse", left, right })) as A | B;
}

/** Reattach a read-only handle to a cell reference without claiming ownership. */
export function readOnlyCell<T>(ref: CellRef): ReadableCell<T> {
  const frozenRef: CellRef = Object.freeze({ id: ref.id });
  return Object.freeze({
    ref: frozenRef,
    *read(): Tx<T> {
      return (yield txInstruction({ kind: "read", ref: frozenRef })) as T;
    },
    *closed(): Tx<boolean> {
      return (yield txInstruction({ kind: "closed", ref: frozenRef })) as boolean;
    },
  });
}

/** Reattach a read-write handle to a cell reference without claiming ownership. */
export function cellHandle<T>(ref: CellRef): WritableCell<T> {
  const frozenRef: CellRef = Object.freeze({ id: ref.id });
  return Object.freeze({
    ref: frozenRef,
    *read(): Tx<T> {
      return (yield txInstruction({ kind: "read", ref: frozenRef })) as T;
    },
    *closed(): Tx<boolean> {
      return (yield txInstruction({ kind: "closed", ref: frozenRef })) as boolean;
    },
    *write(value: T): Tx<void> {
      yield txInstruction({ kind: "write", ref: frozenRef, value });
    },
  });
}

type EvalOutcome<T> =
  | {
      readonly status: "committed";
      readonly value: T;
      readonly reads: Set<string>;
      readonly writes: Map<string, unknown>;
    }
  | { readonly status: "retry"; readonly reads: Set<string> }
  | { readonly status: "threw"; readonly error: unknown; readonly reads: Set<string> };

/** Clone staged values so speculative mutations in a retrying branch cannot leak on rollback. */
function cloneMap(source?: ReadonlyMap<string, unknown>): Map<string, unknown> {
  const copy = new Map<string, unknown>();
  if (source) {
    for (const [key, value] of source) {
      copy.set(key, structuredClone(value));
    }
  }
  return copy;
}

/**
 * Synchronously evaluate a transactional work factory against `records` using
 * isolated branch-local staged writes. On retry or error, staged writes are discarded
 * while read dependencies are returned so enclosing `catch` + `retry()` retains them.
 */
function evaluateTxBranch<T>(
  records: CellStoreRecords,
  work: Work<T, TxInstruction>,
  inheritedWrites?: ReadonlyMap<string, unknown>,
): EvalOutcome<T> {
  const reads = new Set<string>();
  const writes = cloneMap(inheritedWrites);

  function load(ref: CellRef): CellRecord {
    const record = records.getCell(ref.id);
    if (!record) {
      throw new Error(`Unknown cell: ${ref.id}`);
    }
    return record;
  }

  function injectError(
    iterator: Iterator<TxInstruction, T, unknown>,
    error: unknown,
  ): IteratorResult<TxInstruction, T> {
    if (!iterator.throw) {
      throw error;
    }
    return iterator.throw(error);
  }

  const iterator = work()[Symbol.iterator]();
  let step: IteratorResult<TxInstruction, T>;
  try {
    step = iterator.next();
    while (!step.done) {
      const value: unknown = step.value;
      const command =
        typeof value === "object" && value !== null ? txCommands.get(value) : undefined;
      if (!command) {
        throw new Error("Unsupported instruction inside atomic transaction");
      }
      if (command.kind === "retry") {
        iterator.return?.();
        return { status: "retry", reads };
      }
      if (command.kind === "closed") {
        const record = load(command.ref);
        if (!record.closed) {
          reads.add(record.id);
        }
        step = iterator.next(record.closed);
        continue;
      }
      if (command.kind === "fenced") {
        const record = load(command.ref);
        const fenced = record.closed || Boolean(record.fenced);
        if (!fenced) {
          reads.add(record.id);
        }
        step = iterator.next(fenced);
        continue;
      }
      if (command.kind === "read-retained") {
        const record = load(command.ref);
        const current = writes.has(record.id) ? writes.get(record.id) : record.value;
        step = iterator.next(structuredClone(current));
        continue;
      }
      if (command.kind === "read") {
        const record = load(command.ref);
        if (record.closed) {
          step = injectError(iterator, new CellClosedError(command.ref));
          continue;
        }
        reads.add(record.id);
        const current = writes.has(record.id) ? writes.get(record.id) : record.value;
        step = iterator.next(structuredClone(current));
        continue;
      }
      if (command.kind === "write") {
        const record = load(command.ref);
        if (record.closed) {
          step = injectError(iterator, new CellClosedError(command.ref));
          continue;
        }
        assertNoFreshAuthority(command.value);
        writes.set(record.id, structuredClone(command.value));
        step = iterator.next(undefined);
        continue;
      }
      // orElse: evaluate left on an isolated branch copy; always merge its reads so
      // both retry and caught branch exceptions retain dependencies while discarding writes.
      const leftResult = evaluateTxBranch(records, command.left, writes);
      for (const id of leftResult.reads) {
        reads.add(id);
      }
      if (leftResult.status === "threw") {
        step = injectError(iterator, leftResult.error);
        continue;
      }
      if (leftResult.status === "committed") {
        writes.clear();
        for (const [id, written] of leftResult.writes) {
          writes.set(id, written);
        }
        step = iterator.next(leftResult.value);
        continue;
      }
      const rightResult = evaluateTxBranch(records, command.right, writes);
      for (const id of rightResult.reads) {
        reads.add(id);
      }
      if (rightResult.status === "threw") {
        step = injectError(iterator, rightResult.error);
        continue;
      }
      if (rightResult.status === "committed") {
        writes.clear();
        for (const [id, written] of rightResult.writes) {
          writes.set(id, written);
        }
        step = iterator.next(rightResult.value);
        continue;
      }
      iterator.return?.();
      return { status: "retry", reads };
    }
    return { status: "committed", value: step.value, reads, writes };
  } catch (error) {
    iterator.return?.();
    return { status: "threw", error, reads };
  }
}

function evaluateTx<T>(
  records: CellStoreRecords,
  work: Work<T, TxInstruction>,
):
  | {
      readonly status: "committed";
      readonly value: T;
      readonly reads: Set<string>;
      readonly writes: Map<string, unknown>;
    }
  | { readonly status: "retry"; readonly reads: Set<string> } {
  txEvaluationDepth++;
  try {
    const outcome = evaluateTxBranch(records, work);
    if (outcome.status === "threw") {
      throw outcome.error;
    }
    return outcome;
  } finally {
    txEvaluationDepth--;
  }
}

function wakeWaiters(records: CellStoreRecords, touchedCellIds: Iterable<string>): string[] {
  const woke = new Set<string>();
  for (const cellId of touchedCellIds) {
    for (const executionId of records.listWaitingOn(cellId)) {
      if (woke.has(executionId)) {
        continue;
      }
      const execution = records.getExecution(executionId);
      if (!execution || execution.status !== "waiting") {
        continue;
      }
      records.setInterests(executionId, []);
      records.setExecution({
        id: execution.id,
        program: execution.program,
        input: execution.input,
        revision: execution.revision + 1,
        frontier: execution.frontier,
        lastScope: execution.lastScope,
        cancellation: execution.cancellation,
        cancellationIntent: execution.cancellationIntent,
        status: "eligible",
        pending: execution.pending,
      });
      woke.add(executionId);
    }
  }
  return [...woke];
}

function applyCellWrites(
  records: CellStoreRecords,
  writes: ReadonlyMap<string, unknown>,
): string[] {
  const changed: string[] = [];
  for (const [id, value] of writes) {
    const existing = records.getCell(id);
    if (!existing) {
      throw new Error(`Unknown cell: ${id}`);
    }
    if (existing.closed) {
      throw new CellClosedError({ id });
    }
    records.setCell({
      ...existing,
      value,
      version: existing.version + 1,
    });
    changed.push(id);
  }
  return wakeWaiters(records, changed);
}

function isProtectedByCancellationScope(
  ownerScope: ScopeBoundary | undefined,
  activeScope: ScopeBoundary | undefined,
): boolean {
  if (!ownerScope || !activeScope) {
    return false;
  }
  // Cleanup-phase cells are protected while cleanup runs; body-phase cells are NOT
  // protected once the execution has exited its critical mask into cleanup!
  if (activeScope.phase === "cleanup") {
    return ownerScope.phase === "cleanup";
  }
  const lineage = [...(activeScope.ancestors ?? []), activeScope.scopeId];
  const start = activeScope.maskOwner ? lineage.indexOf(activeScope.maskOwner) : -1;
  if (start >= 0 && lineage.slice(start).includes(ownerScope.scopeId)) {
    return true;
  }
  return false;
}

/**
 * Transactionally fence unprotected cells owned by a cancelled execution so external
 * dispatchers/resolvers cannot claim or settle new work. When `activeScope` exits a
 * critical mask (e.g. entering cleanup or outer body), previously protected body cells
 * are fenced on that boundary transition.
 */
function fenceOwnedCells(
  records: CellStoreRecords,
  executionId: string,
  activeScope?: ScopeBoundary,
): string[] {
  const touched: string[] = [];
  for (const record of records.listCellsByOwner(executionId)) {
    if (record.closed || record.fenced) {
      continue;
    }
    if (isProtectedByCancellationScope(record.ownerScope, activeScope)) {
      continue;
    }
    records.setCell({
      ...record,
      fenced: true,
      version: record.version + 1,
    });
    touched.push(record.id);
  }
  return wakeWaiters(records, touched);
}

function closeCellRecord(
  records: CellStoreRecords,
  ref: CellRef,
  options: {
    readonly expectedOwner?: string | undefined;
    readonly expectedScope?: ScopeBoundary | undefined;
    readonly requireUnowned?: boolean | undefined;
  } = {},
): string[] {
  const existing = records.getCell(ref.id);
  if (!existing) {
    throw new Error(`Unknown cell: ${ref.id}`);
  }
  if (options.requireUnowned && existing.owner !== undefined) {
    throw new Error(`Cannot close execution-owned cell ${ref.id} through store.close`);
  }
  if (options.expectedOwner !== undefined && existing.owner !== options.expectedOwner) {
    throw new Error(`Cell ${ref.id} is not owned by execution ${options.expectedOwner}`);
  }
  if (
    options.expectedScope !== undefined &&
    existing.ownerScope !== undefined &&
    existing.ownerScope.scopeId !== options.expectedScope.scopeId
  ) {
    throw new Error(
      `Cell ${ref.id} belongs to scope ${existing.ownerScope.scopeId}, not ${options.expectedScope.scopeId}`,
    );
  }
  if (existing.closed) {
    return [];
  }
  records.setCell({
    ...existing,
    closed: true,
    fenced: true,
    version: existing.version + 1,
  });
  return wakeWaiters(records, [ref.id]);
}

function recordRequest(instruction: CellInstruction): CellRecordRequest {
  if (instruction.kind === "cell/atomic") {
    assertNoFreshAuthority(instruction.evidence);
    return instruction.evidence !== undefined
      ? { kind: "cell/atomic", key: instruction.key, evidence: instruction.evidence }
      : { kind: "cell/atomic", key: instruction.key };
  }
  if (instruction.kind === "cell/allocate") {
    assertNoFreshAuthority(instruction.initial);
  }
  return instruction;
}

/**
 * Create a scoped durable guest with the cell standard-library vocabulary.
 * Cells created via `createCell` belong to the active logical scope and are
 * automatically closed when that scope exits normally, errors, or cancels.
 */
export function createCellGuest<T>(
  work: (cells: CellLibrary, scope: LogicalScope) => Operation<T, CellGuestInstruction>,
): Guest<T, CellInstruction, never> {
  return createScopedGuest((rootScope, active) => {
    const library: CellLibrary = {
      *createCell<V>(initial: V) {
        const { scope, exiting } = active();
        if (exiting) {
          throw new Error("Cell acquisition needs a live logical owner");
        }
        return yield* scope.critical(function* () {
          const ref = (yield {
            kind: "cell/allocate",
            initial,
          } satisfies CellInstruction) as CellRef;
          yield* scope.ensure(function* () {
            yield { kind: "cell/close", ref } satisfies CellInstruction;
          });
          return cellHandle<V>(ref);
        });
      },
      cell: cellHandle,
      readOnlyCell,
      *atomic<V>(body: Work<V, TxInstruction>, key = "atomic", evidence?: unknown) {
        return (yield {
          kind: "cell/atomic",
          key,
          evidence,
          run: body,
        } satisfies CellInstruction) as V;
      },
      *read<V>(target: ReadableCell<V>) {
        return (yield {
          kind: "cell/atomic",
          key: "cell:read",
          evidence: target.ref,
          run: () => target.read(),
        } satisfies CellInstruction) as V;
      },
      *write<V>(target: WritableCell<V>, value: V) {
        yield {
          kind: "cell/atomic",
          key: "cell:write",
          evidence: { ref: target.ref, value },
          run: () => target.write(value),
        } satisfies CellInstruction;
      },
    };
    return work(library, rootScope);
  });
}

/** Bind high-level cell and execution operations to a storage backend. */
export function createCellStore<Y = never>(
  backend: CellStoreBackend<Y>,
  options: { readonly equals: (left: unknown, right: unknown) => boolean },
): CellStore<Y> {
  const { equals } = options;
  const store: CellStore<Y> = {
    *allocate<T>(initial: T) {
      if (txEvaluationDepth > 0) {
        throw new Error("Cannot invoke store.allocate inside an atomic transaction");
      }
      assertNoFreshAuthority(initial);
      const ref = yield* backend.transact((records) => {
        const created: CellRef = Object.freeze({ id: `cell:${crypto.randomUUID()}` });
        records.setCell({
          id: created.id,
          value: initial,
          version: 0,
          closed: false,
        });
        return created;
      });
      return cellHandle<T>(ref);
    },
    *close(ref) {
      if (txEvaluationDepth > 0) {
        throw new Error("Cannot invoke store.close inside an atomic transaction");
      }
      return yield* backend.transact((records) =>
        closeCellRecord(records, ref, { requireUnowned: true }),
      );
    },
    transact<T>(work: Work<T, TxInstruction>): FreshTransactionOperation<T, Y> {
      const op = (function* (): Operation<FreshTransactionResult<T>, Y> {
        if (txEvaluationDepth > 0) {
          throw new Error(
            "Cannot nest a fresh store.transact inside a replayable atomic transaction",
          );
        }
        const result = yield* backend.transact((records): FreshTransactionResult<T> => {
          const outcome = evaluateTx(records, work);
          if (outcome.status === "retry") {
            if (outcome.reads.size === 0) {
              throw new EmptyRetryError();
            }
            return {
              status: "retry",
              interests: [...outcome.reads],
            } as unknown as FreshTransactionResult<T>;
          }
          // Reject returning already-issued fresh authority (prevents marker stripping via clone)
          // and validate cloneability before applying writes so Memory and SQLite agree on failure.
          assertNoFreshAuthority(outcome.value);
          const detachedValue = structuredClone(outcome.value);
          const woke = applyCellWrites(records, outcome.writes);
          return {
            status: "committed",
            value: detachedValue,
            woke,
          } as unknown as FreshTransactionResult<T>;
        });
        return markFreshAuthority(result);
      })();
      return op as FreshTransactionOperation<T, Y>;
    },
    admit(id, program, input) {
      assertNoFreshAuthority(input);
      return backend.transact((records) => {
        const existing = records.getExecution(id);
        if (existing) {
          if (existing.program !== program || !equals(existing.input, input)) {
            throw new Error(`Conflicting admission for execution ${id}`);
          }
          return existing;
        }
        const initial: CellExecutionSnapshot = {
          id,
          program,
          input,
          revision: 0,
          frontier: { position: 0, receipt: null },
          status: "eligible",
        };
        records.setExecution(initial);
        return initial;
      });
    },
    readExecution<R = unknown>(id: string) {
      return backend.transact(
        (records) => records.getExecution(id) as CellExecutionSnapshot<R> | undefined,
      );
    },
    history(id, from, end, limit) {
      return backend.history(id, from, end, limit);
    },
    cancel(id, reason) {
      return backend.transact((records) => {
        const existing = records.getExecution(id);
        if (!existing) {
          throw new Error(`Unknown execution: ${id}`);
        }
        if (existing.status === "completed" || existing.status === "cancelled") {
          return existing;
        }
        if (existing.cancellation || existing.cancellationIntent) {
          return existing;
        }
        const pending = existing.pending;
        records.setInterests(id, []);
        if (pending) {
          fenceOwnedCells(records, id, pending.scope);
          const updated: CellExecutionSnapshot = {
            id: existing.id,
            program: existing.program,
            input: existing.input,
            revision: existing.revision + 1,
            frontier: existing.frontier,
            lastScope: pending.scope ?? existing.lastScope,
            status: "eligible",
            cancellation: {
              position: existing.frontier.position,
              requestId: pending.id,
              request: pending.request,
              scope: pending.scope,
              reason,
            },
          };
          records.setExecution(updated);
          return updated;
        }
        // Execution is eligible between decisions or freshly admitted: use lastScope so
        // an active critical region stays protected until reconstruction observes its next
        // boundary (and fences remaining body cells once protection exits).
        fenceOwnedCells(records, id, existing.lastScope);
        const updated: CellExecutionSnapshot = {
          id: existing.id,
          program: existing.program,
          input: existing.input,
          revision: existing.revision + 1,
          frontier: existing.frontier,
          lastScope: existing.lastScope,
          status: "eligible",
          cancellationIntent: {
            reason,
            requestedAtPosition: existing.frontier.position,
          },
        };
        records.setExecution(updated);
        return updated;
      });
    },
    eligible() {
      return backend.transact((records) => records.listEligible());
    },
  };
  storeBackends.set(store, backend);
  return Object.freeze(store);
}

function serializePortableError(error: unknown):
  | { readonly kind: "cell-closed"; readonly ref: CellRef; readonly message: string }
  | {
      readonly kind: "tx-domain";
      readonly code: string;
      readonly message: string;
      readonly detail: unknown;
    }
  | undefined {
  if (error instanceof CellClosedError) {
    return { kind: "cell-closed", ref: error.ref, message: error.message };
  }
  if (error instanceof TransactionDomainError) {
    assertNoFreshAuthority(error.detail);
    return {
      kind: "tx-domain",
      code: error.code,
      message: error.message,
      detail: structuredClone(error.detail),
    };
  }
  return undefined;
}

function deserializePortableOutcome(outcome: Outcome<unknown, unknown>): Outcome<unknown, unknown> {
  if (outcome.ok || typeof outcome.error !== "object" || outcome.error === null) {
    return outcome;
  }
  const encoded = outcome.error as {
    kind?: unknown;
    ref?: CellRef;
    code?: string;
    message?: string;
    detail?: unknown;
  };
  if (encoded.kind === "cell-closed" && encoded.ref) {
    return { ok: false, error: new CellClosedError(encoded.ref, encoded.message) };
  }
  if (encoded.kind === "tx-domain" && typeof encoded.code === "string") {
    const reviver = domainErrorRevivers.get(encoded.code);
    const message = encoded.message ?? encoded.code;
    return {
      ok: false,
      error: reviver
        ? reviver(message, encoded.detail)
        : new TransactionDomainError(encoded.code, message, encoded.detail),
    };
  }
  return outcome;
}

/**
 * Advance a durable cell execution by one decision (allocate, atomic, close, complete,
 * cancel, or park on retry). Uses the real `@sweatpan.ts/durable` replay recovery engine
 * and commits cell mutations, wakeups, and accepted history in one serializable transaction.
 *
 * @throws {JournalConflict} If a concurrent driver advanced or cancelled the execution.
 * Drivers may safely re-invoke `stepCellExecution` or use `runCellExecution` (which retries
 * stale revisions automatically).
 */
export function* stepCellExecution<R, Y>(
  composition: Composition<Y>,
  store: CellStore<Y>,
  options: {
    readonly id: string;
    readonly program: string;
    readonly acquire: (input: unknown) => Operation<Guest<R, CellInstruction, Y>, Y>;
    readonly equals: (left: unknown, right: unknown) => boolean;
  },
): Operation<CellAdvanceResult<R>, Y> {
  const { id, program, acquire, equals } = options;
  const backend = getBackend(store);
  const snapshot = yield* store.readExecution<R>(id);
  if (!snapshot) {
    throw new Error(`Unknown execution: ${id}`);
  }
  if (snapshot.program !== program) {
    throw new Error(`Program mismatch for execution ${id}`);
  }
  if (snapshot.status === "completed") {
    return { status: "completed", value: snapshot.value };
  }
  if (snapshot.status === "cancelled") {
    return {
      status: "cancelled",
      reason: snapshot.reason,
      failure: snapshot.failure,
    };
  }

  const history: AcceptedHistory<CellRecordRequest, unknown, unknown, Y> = {
    end: snapshot.frontier,
    *at(sequence) {
      if (sequence < 0 || sequence >= snapshot.frontier.position) {
        return undefined;
      }
      const page = yield* store.history(id, sequence, snapshot.frontier.position, 1);
      return page[0];
    },
    read(from, limit) {
      return store.history(id, from, snapshot.frontier.position, limit);
    },
  };

  let liveRequest: CellInstruction | undefined;
  const recovery = createRecovery<R, CellRecordRequest, Y, unknown, unknown>(composition, {
    name: `cells:${id}`,
    program,
    matches: (actual, accepted) => equals(actual, accepted),
    *acquire() {
      const inner = yield* acquire(snapshot.input);
      function adapt(turn: Turn<R, CellInstruction>): Turn<R, CellRecordRequest> {
        if (turn.kind !== "suspended") {
          liveRequest = undefined;
          return turn;
        }
        liveRequest = turn.request;
        return {
          kind: "suspended",
          request: recordRequest(turn.request),
          scope: turn.scope,
        };
      }
      const adapted: Guest<R, CellRecordRequest, Y> = {
        *start() {
          return adapt(yield* inner.start());
        },
        *resume(outcome) {
          return adapt(yield* inner.resume(deserializePortableOutcome(outcome)));
        },
        cancel: inner.cancel
          ? function* (reason: string) {
              return adapt(yield* inner.cancel!(reason));
            }
          : undefined,
        close() {
          return inner.close();
        },
      };
      return adapted;
    },
  });

  return yield* composition.scoped(function* () {
    const recovered = yield* recovery.operations.recover({
      history,
      cancellation: snapshot.cancellation,
    });

    // If a cancellation intent was requested between decisions (no parked boundary yet),
    // bind it to this boundary (preserving active critical-region protection until it exits).
    if (snapshot.cancellationIntent && !snapshot.cancellation) {
      const intent = snapshot.cancellationIntent;
      if (recovered.turn.kind === "suspended") {
        const portable = recovered.turn.request;
        const scope = recovered.turn.scope;
        const sequence = snapshot.frontier.position;
        const requestId = `${id}:${sequence}`;
        yield* backend.transact((records) => {
          const current = records.getExecution(id);
          if (!current || current.revision !== snapshot.revision) {
            throw new JournalConflict("Cell execution revision conflict");
          }
          if (current.status === "completed" || current.status === "cancelled") {
            throw new JournalConflict("Cell execution already settled");
          }
          assertNoFreshAuthority(portable);
          fenceOwnedCells(records, id, scope);
          records.setInterests(id, []);
          records.setExecution({
            id: current.id,
            program: current.program,
            input: current.input,
            revision: current.revision + 1,
            frontier: current.frontier,
            lastScope: scope,
            status: "eligible",
            cancellation: {
              position: sequence,
              requestId,
              request: structuredClone(portable),
              scope,
              reason: intent.reason,
            },
          });
        });
        return { status: "accepted", sequence };
      }
      if (recovered.turn.kind === "completed") {
        return yield* backend.transact((records): CellAdvanceResult<R> => {
          const current = records.getExecution(id);
          if (!current || current.revision !== snapshot.revision) {
            throw new JournalConflict("Cell execution revision conflict");
          }
          fenceOwnedCells(records, id);
          records.setInterests(id, []);
          records.setExecution({
            id: current.id,
            program: current.program,
            input: current.input,
            revision: current.revision + 1,
            frontier: current.frontier,
            status: "cancelled",
            reason: intent.reason,
          });
          return { status: "cancelled", reason: intent.reason };
        });
      }
    }

    if (recovered.turn.kind === "completed") {
      const value = recovered.turn.value;
      return yield* backend.transact((records): CellAdvanceResult<R> => {
        const current = records.getExecution(id);
        if (!current || current.revision !== snapshot.revision) {
          throw new JournalConflict("Cell execution revision conflict");
        }
        if (current.status === "completed" || current.status === "cancelled") {
          throw new JournalConflict("Cell execution already settled");
        }
        if (current.pending) {
          throw new Error("Reconstructed guest completed instead of reproducing parked request");
        }
        assertNoFreshAuthority(value);
        const detachedValue = structuredClone(value);
        records.setInterests(id, []);
        records.setExecution({
          id: current.id,
          program: current.program,
          input: current.input,
          revision: current.revision + 1,
          frontier: current.frontier,
          status: "completed",
          value: detachedValue,
        });
        return { status: "completed", value: detachedValue };
      });
    }

    if (recovered.turn.kind === "cancelled") {
      const reason = recovered.turn.reason;
      const failure = recovered.turn.failure;
      return yield* backend.transact((records): CellAdvanceResult<R> => {
        const current = records.getExecution(id);
        if (!current || current.revision !== snapshot.revision) {
          throw new JournalConflict("Cell execution revision conflict");
        }
        if (current.status === "completed" || current.status === "cancelled") {
          throw new JournalConflict("Cell execution already settled");
        }
        if (current.pending) {
          throw new Error("Reconstructed guest cancelled instead of reproducing parked request");
        }
        fenceOwnedCells(records, id);
        records.setInterests(id, []);
        records.setExecution({
          id: current.id,
          program: current.program,
          input: current.input,
          revision: current.revision + 1,
          frontier: current.frontier,
          status: "cancelled",
          reason,
          failure,
        });
        return {
          status: "cancelled",
          reason,
          failure,
        };
      });
    }

    const instruction = liveRequest;
    if (!instruction) {
      throw new Error("Missing live cell instruction at suspension boundary");
    }
    const portable = recovered.turn.request;
    const scope = recovered.turn.scope;
    const sequence = snapshot.frontier.position;
    const requestId = `${id}:${sequence}`;

    return yield* backend.transact((records): CellAdvanceResult<R> => {
      const current = records.getExecution(id);
      if (!current || current.revision !== snapshot.revision) {
        throw new JournalConflict("Cell execution revision conflict");
      }
      if (current.status === "completed" || current.status === "cancelled") {
        throw new JournalConflict("Cell execution already settled");
      }
      if (
        current.pending &&
        (!equals(current.pending.request, portable) || !sameScope(current.pending.scope, scope))
      ) {
        throw new Error("Suspended cell instruction differs from parked request");
      }

      // If cancellation is active and the execution has now exited its critical mask
      // (e.g. entered cleanup or an outer unprotected boundary), fence any remaining
      // unprotected body cells transactionally before parking or accepting!
      if (current.cancellation || current.cancellationIntent) {
        fenceOwnedCells(records, id, scope);
      }

      const accept = (outcome: Outcome<unknown, unknown>): CellAdvanceResult<R> => {
        assertNoFreshAuthority(outcome);
        assertNoFreshAuthority(portable);
        const detachedOutcome = structuredClone(outcome);
        const entry: Accepted<CellRecordRequest, unknown, unknown> = {
          sequence,
          receipt: requestId,
          request: structuredClone(portable),
          scope,
          outcome: detachedOutcome,
        };
        records.appendHistory(id, entry);
        records.setInterests(id, []);
        records.setExecution({
          id: current.id,
          program: current.program,
          input: current.input,
          revision: current.revision + 1,
          frontier: { position: sequence + 1, receipt: requestId },
          lastScope: scope,
          cancellation: current.cancellation,
          cancellationIntent: current.cancellationIntent,
          status: "eligible",
        });
        return { status: "accepted", sequence };
      };

      if (instruction.kind === "cell/allocate") {
        assertNoFreshAuthority(instruction.initial);
        const ref: CellRef = Object.freeze({ id: `cell:${id}:${sequence}` });
        records.setCell({
          id: ref.id,
          owner: id,
          ownerScope: scope,
          value: structuredClone(instruction.initial),
          version: 0,
          closed: false,
        });
        return accept({ ok: true, value: ref });
      }

      if (instruction.kind === "cell/close") {
        closeCellRecord(records, instruction.ref, {
          expectedOwner: id,
          expectedScope: scope,
        });
        return accept({ ok: true, value: undefined });
      }

      // cell/atomic
      try {
        const evaluated = evaluateTx(records, instruction.run);
        if (evaluated.status === "retry") {
          if (evaluated.reads.size === 0) {
            throw new EmptyRetryError();
          }
          assertNoFreshAuthority(portable);
          const interests = [...evaluated.reads];
          records.setInterests(id, interests);
          records.setExecution({
            id: current.id,
            program: current.program,
            input: current.input,
            revision: current.revision + 1,
            frontier: current.frontier,
            lastScope: scope,
            cancellation: current.cancellation,
            cancellationIntent: current.cancellationIntent,
            status: "waiting",
            pending: {
              id: requestId,
              sequence,
              request: structuredClone(portable),
              scope,
            },
            interests,
          });
          return { status: "waiting", interests };
        }
        // Validate cloneability before applying writes so Memory and SQLite agree on commit failure.
        assertNoFreshAuthority(evaluated.value);
        const detachedValue = structuredClone(evaluated.value);
        applyCellWrites(records, evaluated.writes);
        return accept({ ok: true, value: detachedValue });
      } catch (error) {
        const portableError = serializePortableError(error);
        if (portableError) {
          return accept({ ok: false, error: portableError });
        }
        throw error;
      }
    });
  });
}

/**
 * Advance a durable cell execution until it waits on cells, completes, or cancels.
 * Automatically retries on `JournalConflict` caused by concurrent drivers or wakes.
 */
export function* runCellExecution<R, Y>(
  composition: Composition<Y>,
  store: CellStore<Y>,
  options: {
    readonly id: string;
    readonly program: string;
    readonly acquire: (input: unknown) => Operation<Guest<R, CellInstruction, Y>, Y>;
    readonly equals: (left: unknown, right: unknown) => boolean;
  },
): Operation<Exclude<CellAdvanceResult<R>, { status: "accepted" }>, Y> {
  while (true) {
    const step = yield* composition.catchError(
      () => stepCellExecution(composition, store, options),
      function* (error) {
        if (error instanceof JournalConflict) {
          return { status: "accepted" as const, sequence: -1 };
        }
        throw error;
      },
    );
    if (step.status !== "accepted") {
      return step;
    }
  }
}
