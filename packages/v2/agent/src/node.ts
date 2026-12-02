import { createNodeWorkerPlacement } from "@sweatpan.ts/execution-worker/node";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createProviderChatSampling } from "@sweatpan.ts/chat";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import type { EffectionYield } from "@sweatpan.ts/runtime-effection";
import { configureFramework } from "./infrastructure.ts";
import { createChatApp } from "./chat-app.ts";
import type { ChatApp, NodeChatAppConfig } from "./contracts.ts";
export { configureFramework } from "./infrastructure.ts";
export type { NodeChatAppConfig } from "./contracts.ts";

/** Resolve a package subpath or relative worker specifier into a file URL for `NodeChatAppConfig.worker`. */
export function resolveWorkerEntry(fromModuleUrl: string, specifier: string): URL {
  return pathToFileURL(createRequire(fromModuleUrl).resolve(specifier));
}

/** Effection/SQLite/Pi preset. Each executing run owns a fresh database connection
 * closed on success, failure or cancellation. Provider credentials are resolved
 * before mutation storage opens; GET remains read only. */
export function createNodeChatApp(
  framework: ReturnType<typeof configureFramework>,
  config: NodeChatAppConfig,
): ChatApp<EffectionYield> {
  const { runtime } = framework;
  const local = typeof config.effects === "function" ? [config.effects] : (config.effects ?? []);
  return createChatApp(runtime, {
    id: config.id,
    system: config.system,
    tools: config.tools,
    effects: framework.effects ? [framework.effects, ...local] : local,
    configureConversation: config.configureConversation,
    samplingMiddleware: config.samplingMiddleware,
    projectEvents: config.projectEvents,
    placement: config.worker ? createNodeWorkerPlacement(runtime, config.worker) : undefined,
    errorMessage: config.errorMessage,
    openStore: framework.openStore,
    *sampling() {
      const { model, provider } = yield* runtime.fromPromise(() =>
        createPiAiCatalogProvider(runtime, config.model, process.env.OPENAI_BASE_URL ?? null),
      );
      return createProviderChatSampling(model, provider);
    },
  });
}
