import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Operation } from "@standard-durability/core";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { OwnedJournal } from "@sweatpan.ts/durable";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createSqliteJournalStore } from "./journal.ts";
import { createNodeSqliteConnection } from "./connection.ts";
import { v8Serializer } from "./serializer.ts";

/** Node SQLite storage for a tool host. Each `open` takes a fresh connection from
 * `openDatabase` and closes it when the calling command scope exits. Requests
 * round-trip through `v8Serializer`, so replay compares them structurally. */
export function sqliteToolStorage<Y>(runtime: Runtime<Y>, openDatabase: () => DatabaseSync) {
  return {
    matches: isDeepStrictEqual,
    *open(
      execution: string,
      program: string,
    ): Operation<OwnedJournal<unknown, CapabilityRequest, unknown, string, unknown, Y>, Y> {
      const db = openDatabase();
      yield* runtime.composition.ensure(function* () {
        db.close();
      });
      return createSqliteJournalStore<unknown, CapabilityRequest, unknown, string, unknown, Y>({
        connection: createNodeSqliteConnection(db),
        id: execution,
        program,
        equals: isDeepStrictEqual,
        serialization: {
          *resolve() {
            return v8Serializer;
          },
        },
      }).open();
    },
  };
}
