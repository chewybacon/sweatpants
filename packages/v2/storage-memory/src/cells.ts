import type { Accepted } from "@sweatpan.ts/durable";
import {
  createCellStore,
  type CellExecutionSnapshot,
  type CellRecord,
  type CellRecordRequest,
  type CellStore,
  type CellStoreBackend,
  type CellStoreRecords,
} from "@sweatpan.ts/durable/cells";

export interface MemoryCellStoreOptions {
  readonly equals: (left: unknown, right: unknown) => boolean;
}

/**
 * In-memory serializable store for transactional cells and durable cell executions.
 * Transactions stage all mutations and discard them on throw; all returned values are detached.
 */
export function createMemoryCellStore(options: MemoryCellStoreOptions): CellStore {
  const cells = new Map<string, CellRecord>();
  const executions = new Map<string, CellExecutionSnapshot>();
  const interests = new Map<string, readonly string[]>();
  const history = new Map<string, Accepted<CellRecordRequest, unknown, unknown>[]>();

  const backend: CellStoreBackend = {
    *transact(work) {
      const stagedCells = new Map<string, CellRecord>();
      const stagedExecutions = new Map<string, CellExecutionSnapshot>();
      const stagedInterests = new Map<string, readonly string[]>();
      const stagedAppends = new Map<string, Accepted<CellRecordRequest, unknown, unknown>[]>();

      const records: CellStoreRecords = {
        getCell(id) {
          const found = stagedCells.has(id) ? stagedCells.get(id) : cells.get(id);
          return found ? structuredClone(found) : undefined;
        },
        setCell(record) {
          stagedCells.set(record.id, structuredClone(record));
        },
        listCellsByOwner(executionId) {
          const ids = new Set<string>([...cells.keys(), ...stagedCells.keys()]);
          const owned: CellRecord[] = [];
          for (const id of ids) {
            const record = stagedCells.has(id) ? stagedCells.get(id) : cells.get(id);
            if (record?.owner === executionId) {
              owned.push(structuredClone(record));
            }
          }
          return owned;
        },
        getExecution(id) {
          const found = stagedExecutions.has(id) ? stagedExecutions.get(id) : executions.get(id);
          return found ? structuredClone(found) : undefined;
        },
        setExecution(snapshot) {
          stagedExecutions.set(snapshot.id, structuredClone(snapshot));
        },
        listWaitingOn(cellId) {
          const allExecutionIds = new Set<string>([...interests.keys(), ...stagedInterests.keys()]);
          const matched: string[] = [];
          for (const executionId of allExecutionIds) {
            const watched = stagedInterests.has(executionId)
              ? stagedInterests.get(executionId)!
              : (interests.get(executionId) ?? []);
            if (watched.includes(cellId)) {
              matched.push(executionId);
            }
          }
          return matched;
        },
        listEligible() {
          const allExecutionIds = new Set<string>([
            ...executions.keys(),
            ...stagedExecutions.keys(),
          ]);
          const ready: string[] = [];
          for (const executionId of allExecutionIds) {
            const snap = stagedExecutions.has(executionId)
              ? stagedExecutions.get(executionId)
              : executions.get(executionId);
            if (snap?.status === "eligible") {
              ready.push(executionId);
            }
          }
          return ready;
        },
        setInterests(executionId, cellIds) {
          stagedInterests.set(executionId, [...new Set(cellIds)]);
        },
        appendHistory(executionId, entry) {
          const existing = history.get(executionId) ?? [];
          const pending = stagedAppends.get(executionId) ?? [];
          if (entry.sequence !== existing.length + pending.length) {
            throw new Error("Conflicting cell accepted history sequence");
          }
          pending.push(structuredClone(entry));
          stagedAppends.set(executionId, pending);
        },
      };

      const result = work(records);
      // Clone before committing so uncloneable results roll back every staged write.
      const detached = structuredClone(result);
      for (const [id, record] of stagedCells) {
        cells.set(id, record);
      }
      for (const [id, snapshot] of stagedExecutions) {
        executions.set(id, snapshot);
      }
      for (const [executionId, watched] of stagedInterests) {
        if (watched.length === 0) {
          interests.delete(executionId);
        } else {
          interests.set(executionId, watched);
        }
      }
      for (const [executionId, entries] of stagedAppends) {
        const list = history.get(executionId) ?? [];
        list.push(...entries);
        history.set(executionId, list);
      }
      return detached;
    },
    *history(executionId, from, end, limit) {
      return structuredClone(
        (history.get(executionId) ?? []).slice(from, Math.min(end, from + limit)),
      );
    },
  };

  return createCellStore(backend, { equals: options.equals });
}
