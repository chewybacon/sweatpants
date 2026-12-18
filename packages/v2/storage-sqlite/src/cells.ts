import type { Operation } from "@standard-durability/core";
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
import type { Serializer } from "@sweatpan.ts/storage";
import type { SqliteConnection, SqliteRow } from "./contracts.ts";

export interface SqliteCellStoreOptions<Y> {
  readonly connection: SqliteConnection;
  readonly serialization: { resolve(): Operation<Serializer, Y> };
  readonly equals: (left: unknown, right: unknown) => boolean;
}

/**
 * SQLite-backed serializable store for transactional cells and durable cell executions.
 * Transactions run synchronously inside `BEGIN IMMEDIATE` and roll back completely on throw.
 * Transaction results are validated through the active serializer before commit so
 * unserializable values roll back identically to the memory store. Caller owns the connection.
 */
export function createSqliteCellStore<Y = never>(options: SqliteCellStoreOptions<Y>): CellStore<Y> {
  const { connection: db, serialization, equals } = options;

  db.exec(`
    CREATE TABLE IF NOT EXISTS sweatpants_cells (
      id TEXT PRIMARY KEY,
      owner TEXT,
      format TEXT NOT NULL,
      payload BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sweatpants_cells_by_owner
      ON sweatpants_cells (owner);
    CREATE TABLE IF NOT EXISTS sweatpants_cell_executions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      format TEXT NOT NULL,
      payload BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sweatpants_cell_interests (
      execution TEXT NOT NULL,
      cell TEXT NOT NULL,
      PRIMARY KEY (execution, cell)
    );
    CREATE INDEX IF NOT EXISTS sweatpants_cell_interests_by_cell
      ON sweatpants_cell_interests (cell);
    CREATE TABLE IF NOT EXISTS sweatpants_cell_history (
      execution TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      receipt TEXT NOT NULL,
      format TEXT NOT NULL,
      payload BLOB NOT NULL,
      PRIMARY KEY (execution, sequence),
      UNIQUE (execution, receipt)
    );
  `);

  const selectCell = "SELECT format, payload FROM sweatpants_cells WHERE id = ?";
  const selectCellsByOwner = "SELECT format, payload FROM sweatpants_cells WHERE owner = ?";
  const upsertCell =
    "INSERT INTO sweatpants_cells (id, owner, format, payload) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, format=excluded.format, payload=excluded.payload";
  const selectExecution = "SELECT format, payload FROM sweatpants_cell_executions WHERE id = ?";
  const upsertExecution =
    "INSERT INTO sweatpants_cell_executions (id, status, format, payload) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET status=excluded.status, format=excluded.format, payload=excluded.payload";
  const selectEligible = "SELECT id FROM sweatpants_cell_executions WHERE status = 'eligible'";
  const selectWaiters = "SELECT execution FROM sweatpants_cell_interests WHERE cell = ?";
  const deleteInterests = "DELETE FROM sweatpants_cell_interests WHERE execution = ?";
  const insertInterest =
    "INSERT OR IGNORE INTO sweatpants_cell_interests (execution, cell) VALUES (?, ?)";
  const insertHistory =
    "INSERT INTO sweatpants_cell_history (execution, sequence, receipt, format, payload) VALUES (?, ?, ?, ?, ?)";
  const selectHistoryRange =
    "SELECT format, payload FROM sweatpants_cell_history WHERE execution = ? AND sequence >= ? AND sequence < ? ORDER BY sequence LIMIT ?";

  function decode(serializer: Serializer, row: SqliteRow): unknown {
    if (row.format !== serializer.format) {
      throw new Error("Unsupported stored serialization format");
    }
    const payload = row.payload;
    return serializer.decode(
      payload instanceof ArrayBuffer ? new Uint8Array(payload) : (payload as Uint8Array),
    );
  }

  const backend: CellStoreBackend<Y> = {
    *transact(work) {
      const serializer = yield* serialization.resolve();
      const records: CellStoreRecords = {
        getCell(id) {
          const row = db.get(selectCell, id);
          return row ? (decode(serializer, row) as CellRecord) : undefined;
        },
        setCell(record: CellRecord) {
          db.run(
            upsertCell,
            record.id,
            record.owner ?? null,
            serializer.format,
            serializer.encode(record),
          );
        },
        listCellsByOwner(executionId) {
          return db
            .all(selectCellsByOwner, executionId)
            .map((row) => decode(serializer, row) as CellRecord);
        },
        getExecution(id) {
          const row = db.get(selectExecution, id);
          return row ? (decode(serializer, row) as CellExecutionSnapshot) : undefined;
        },
        setExecution(snapshot) {
          db.run(
            upsertExecution,
            snapshot.id,
            snapshot.status,
            serializer.format,
            serializer.encode(snapshot),
          );
        },
        listWaitingOn(cellId) {
          return db.all(selectWaiters, cellId).map((row) => row.execution as string);
        },
        listEligible() {
          return db.all(selectEligible).map((row) => row.id as string);
        },
        setInterests(executionId, cellIds) {
          db.run(deleteInterests, executionId);
          for (const cellId of new Set(cellIds)) {
            db.run(insertInterest, executionId, cellId);
          }
        },
        appendHistory(executionId, entry) {
          db.run(
            insertHistory,
            executionId,
            entry.sequence,
            entry.receipt,
            serializer.format,
            serializer.encode(entry),
          );
        },
      };

      return db.transaction(() => {
        const result = work(records);
        if (result === undefined) {
          return result;
        }
        // Validate & detach via serializer inside the transaction so unserializable results
        // roll back every SQLite write identically to MemoryCellStore.
        return serializer.decode(serializer.encode(result)) as typeof result;
      });
    },
    *history(executionId, from, end, limit) {
      const serializer = yield* serialization.resolve();
      return db
        .all(selectHistoryRange, executionId, from, end, limit)
        .map((row) => decode(serializer, row) as Accepted<CellRecordRequest, unknown, unknown>);
    },
  };

  return createCellStore(backend, { equals });
}
