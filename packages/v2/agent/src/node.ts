import { createNodeWorkerPlacement } from "@sweatpan.ts/execution-worker/node";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createProviderChatSampling } from "@sweatpan.ts/chat";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { createRuntime, type EffectionYield } from "@sweatpan.ts/runtime-effection";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { createChatApp } from "./chat-app.ts";
import type { ChatApp, NodeChatAppConfig } from "./contracts.ts";

export type { NodeChatAppConfig } from "./contracts.ts";

/** Resolve a package subpath or relative worker specifier into a file URL for `NodeChatAppConfig.worker`. */
export function resolveWorkerEntry(fromModuleUrl: string, specifier: string): URL {
  return pathToFileURL(createRequire(fromModuleUrl).resolve(specifier));
}

/** Effection/SQLite/Pi preset. Each executing run owns a fresh database connection
 * closed on success, failure or cancellation. Provider credentials are resolved
 * before mutation storage opens; GET remains read only. */
export function createNodeChatApp(config: NodeChatAppConfig): ChatApp<EffectionYield> {
  const runtime = createRuntime();
  return createChatApp(runtime, {
    id: config.id,
    system: config.system,
    tools: config.tools,
    effects: config.effects,
    configureConversation: config.configureConversation,
    samplingMiddleware: config.samplingMiddleware,
    projectEvents: config.projectEvents,
    placement: config.worker ? createNodeWorkerPlacement(runtime, config.worker) : undefined,
    errorMessage: config.errorMessage,
    *openStore() {
      if (config.database !== ":memory:" && config.database !== "") {
        mkdirSync(dirname(config.database), { recursive: true });
      }
      const db = new DatabaseSync(config.database);
      yield* runtime.composition.ensure(function* () {
        db.close();
      });
      return createSqliteConversationStore<EffectionYield>({
        connection: createNodeSqliteConnection(db),
        serializer: v8Serializer,
      });
    },
    *sampling() {
      const { model, provider } = yield* runtime.fromPromise(() =>
        createPiAiCatalogProvider(runtime, config.model, process.env.OPENAI_BASE_URL ?? null),
      );
      return createProviderChatSampling(model, provider);
    },
  });
}
