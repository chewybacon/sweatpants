import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Operation } from "@standard-durability/core";
import { routingPolicy, type ToolEffects, type ToolRouting } from "@sweatpan.ts/tools/internal";
import type { DecisionProvider } from "@sweatpan.ts/providers";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createRuntime, type EffectionYield } from "@sweatpan.ts/runtime-effection";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createToolHost, type ToolSampleHandler } from "@sweatpan.ts/tools";
import {
  sqliteToolStorage,
  createNodeSqliteConnection,
  v8Serializer,
} from "@sweatpan.ts/storage-sqlite/node";

export type FrameworkEffectsInstaller = (context: {
  readonly effects: ToolEffects<EffectionYield>;
}) => Operation<void, EffectionYield>;

/** Eager `DecisionProvider` or lazy factory receiving the framework's `runtime`.
 * Lazy factories resolve on demand so `configureFramework(...)` never opens IO or checks credentials. */
export type FrameworkDecisionOption =
  | DecisionProvider<EffectionYield>
  | ((
      runtime: Runtime<EffectionYield>,
    ) => Operation<DecisionProvider<EffectionYield>, EffectionYield>);

/** Bind durable infrastructure once, without exposing any tools or opening a database. */
export function configureFramework(config: {
  readonly database: string;
  readonly routing?: ToolRouting;
  /** A simulation owns its services. Only the listed elicitations have participants.
   * Participants may hold a wait and reply later through the normal transport. */
  readonly simulation?: { readonly responders: readonly { readonly id: string }[] };
  readonly effects?: FrameworkEffectsInstaller | readonly FrameworkEffectsInstaller[];
  /** Optional sampler for direct/MCP tools that declare `.samples()`
   * (for example `createToolSampleHandler(sampling)` from `@sweatpan.ts/chat`). */
  readonly sample?: ToolSampleHandler<EffectionYield>;
  /** Optional decision provider (or lazy factory receiving `runtime`) for direct/MCP/agent tools
   * that declare `.decides()`. */
  readonly decide?: FrameworkDecisionOption;
}) {
  const { database, sample } = config;
  const routing = routingPolicy(config.routing);
  const simulation =
    config.simulation &&
    Object.freeze({
      responders: Object.freeze(config.simulation.responders.map(({ id }) => id).sort()),
    });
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
  const decideOption = config.decide;
  const decide: DecisionProvider<EffectionYield> | undefined =
    typeof decideOption === "function"
      ? {
          *decide(request) {
            const resolved = yield* decideOption(runtime);
            return yield* resolved.decide(request);
          },
        }
      : decideOption;
  const openDatabase = () => {
    mkdirSync(dirname(database), { recursive: true });
    return new DatabaseSync(database);
  };
  const storage = sqliteToolStorage(runtime, openDatabase);
  const host = createToolHost(runtime, {
    name: "tools",
    routing,
    simulation,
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
  // Hash the supplied implementations, not the framework's adapter wrappers.
  // The environment separately pins deployment-specific configuration.
  const implementation = createHash("sha256")
    .update(
      JSON.stringify([
        simulation,
        installers.map((installer) => installer.toString()),
        sample?.toString(),
        typeof decideOption === "function"
          ? decideOption.toString()
          : decideOption?.decide.toString(),
      ]),
    )
    .digest("hex");
  return Object.freeze({
    runtime,
    routing,
    host,
    openStore,
    effects,
    decide,
    sample,
    storage,
    implementation,
    simulation,
  });
}
