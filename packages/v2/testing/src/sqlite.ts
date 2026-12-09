import { DatabaseSync } from "node:sqlite";
import { createSqliteJournalStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JournalBindingOptions } from "@sweatpan.ts/durable";
import type { Operation } from "@standard-durability/core";
import type { Serializer } from "@sweatpan.ts/storage";

/** Temporary real SQLite connections for in-process hosted journeys; caller must close. */
export function createSqliteJournalRig<R, Q, V, E, S = unknown, Y = never>(
  options: JournalBindingOptions & { serialization?: { resolve(): Operation<Serializer, Y> } },
) {
  const directory = mkdtempSync(join(tmpdir(), "sweatpants-journal-"));
  const path = join(directory, "journal.sqlite");
  const id = crypto.randomUUID();
  const connections = new Set<DatabaseSync>();
  function connect() {
    const database = new DatabaseSync(path);
    connections.add(database);
    const store = createSqliteJournalStore<R, Q, V, E, S, Y>({
      ...options,
      id,
      connection: createNodeSqliteConnection(database),
      serialization: options.serialization ?? {
        *resolve() {
          return v8Serializer;
        },
      },
    });
    return { database, store };
  }
  let current = connect();
  return {
    id,
    /** File owned by this rig, for offline storage-compatibility fixtures. */
    path,
    /** Fresh current-connection intent capability; reacquire after reopening. */
    get activations() {
      return current.store.activations;
    },
    resolve: (request: Parameters<typeof current.store.resolve>[0]) =>
      current.store.resolve(request),
    open: () => current.store.open(),
    /** Separate connection to the same authority, for racing an externally controlled write. */
    connect: () => connect().store.open(),
    /** Close the current connection and recreate the entire store/binding assembly. */
    reopen() {
      current.database.close();
      connections.delete(current.database);
      current = connect();
      return current.store.open();
    },
    close() {
      for (const db of connections) {
        db.close();
      }
      connections.clear();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
