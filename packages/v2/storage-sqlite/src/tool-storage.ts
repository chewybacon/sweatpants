import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createSqliteJournalStore } from "./journal.ts";
import { createNodeSqliteConnection } from "./connection.ts";
import { v8Serializer } from "./serializer.ts";

/** Command-scoped connections for tool execution and atomic admission resolution. */
export function sqliteToolStorage<Y>(runtime: Runtime<Y>, openDatabase: () => DatabaseSync) {
  return {
    matches: isDeepStrictEqual,
    *acquire(execution: string, program: string) {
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
      });
    },
  };
}
