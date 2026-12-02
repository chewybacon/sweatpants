import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Operation } from "@standard-durability/core";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import { createRuntime, type EffectionYield } from "@sweatpan.ts/runtime-effection";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createToolHost } from "@sweatpan.ts/tools";
import {
  sqliteToolStorage,
  createNodeSqliteConnection,
  v8Serializer,
} from "@sweatpan.ts/storage-sqlite/node";

/** Bind durable infrastructure once, without exposing any tools or opening a database. */
export function configureFramework(config: {
  readonly database: string;
  readonly effects?: (context: {
    readonly effects: EffectCapabilities<EffectionYield>;
  }) => Operation<void, EffectionYield>;
}) {
  const { database, effects } = config;
  if (!database || database === ":memory:") {
    throw new Error("Framework storage needs a persistent SQLite path across commands");
  }
  const runtime = createRuntime();
  const openDatabase = () => {
    mkdirSync(dirname(database), { recursive: true });
    return new DatabaseSync(database);
  };
  const storage = sqliteToolStorage(runtime, openDatabase);
  const host = createToolHost(
    runtime,
    effects ? { name: "tools", storage, configure: effects } : { name: "tools", storage },
  );
  function* openStore() {
    const db = openDatabase();
    yield* runtime.composition.ensure(function* () {
      db.close();
    });
    return createSqliteConversationStore<EffectionYield>({
      connection: createNodeSqliteConnection(db),
      serializer: v8Serializer,
    });
  }
  return Object.freeze({ runtime, host, openStore, effects });
}
