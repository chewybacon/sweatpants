import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Operation } from "@standard-durability/core";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type { DecisionProvider } from "@sweatpan.ts/providers";
import { createRuntime, type EffectionYield } from "@sweatpan.ts/runtime-effection";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createToolHost, type ToolSampleHandler } from "@sweatpan.ts/tools";
import {
  sqliteToolStorage,
  createNodeSqliteConnection,
  v8Serializer,
} from "@sweatpan.ts/storage-sqlite/node";

export type FrameworkEffectsInstaller = (context: {
  readonly effects: EffectCapabilities<EffectionYield>;
}) => Operation<void, EffectionYield>;

/** Bind durable infrastructure once, without exposing any tools or opening a database. */
export function configureFramework(config: {
  readonly database: string;
  readonly effects?: FrameworkEffectsInstaller | readonly FrameworkEffectsInstaller[];
  /** Optional sampler for direct/MCP tools that declare `.samples()`. */
  readonly sample?: ToolSampleHandler<EffectionYield>;
  /** Optional decision provider for direct/MCP tools that declare `.decides()`. */
  readonly decide?: DecisionProvider<EffectionYield>;
}) {
  const { database, sample, decide } = config;
  if (!database || database === ":memory:") {
    throw new Error("Framework storage needs a persistent SQLite path across commands");
  }
  const installers =
    typeof config.effects === "function" ? [config.effects] : [...(config.effects ?? [])];
  const effects: FrameworkEffectsInstaller | undefined = installers.length
    ? function* (context) {
        for (const install of installers) {
          yield* install(context);
        }
      }
    : undefined;
  const runtime = createRuntime();
  const openDatabase = () => {
    mkdirSync(dirname(database), { recursive: true });
    return new DatabaseSync(database);
  };
  const storage = sqliteToolStorage(runtime, openDatabase);
  const host = createToolHost(runtime, {
    name: "tools",
    storage,
    sample,
    decide,
    configure: effects,
  });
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
  return Object.freeze({ runtime, host, openStore, effects, decide });
}
