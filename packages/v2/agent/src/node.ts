import { pathToFileURL } from "node:url";
import { createNodeWorkerPlacement } from "@sweatpan.ts/execution-worker/node";
import { createProviderChatSampling } from "@sweatpan.ts/chat";
import {
  createPiAiCatalogDecisionProvider,
  createPiAiCatalogProvider,
} from "@sweatpan.ts/providers-pi-ai";
import type { EffectionYield } from "@sweatpan.ts/runtime-effection";
import { configureFramework } from "./infrastructure.ts";
import { createChatApp } from "./chat-app.ts";
import type { ChatApp, NodeChatAppConfig } from "./contracts.ts";
export { configureFramework } from "./infrastructure.ts";
export type { NodeChatAppConfig } from "./contracts.ts";

function toWorkerUrl(worker: URL | string): URL {
  if (worker instanceof URL) {
    return worker;
  }
  return worker.startsWith("file:") ? new URL(worker) : pathToFileURL(worker);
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
    routing: framework.routing,
    simulation: framework.simulation,
    system: config.system,
    tools: config.tools,
    effects: framework.effects ? [framework.effects, ...local] : local,
    maxRounds: config.maxRounds,
    configureConversation: config.configureConversation,
    samplingMiddleware: config.samplingMiddleware,
    decisionMiddleware: config.decisionMiddleware,
    projectEvents: config.projectEvents,
    placement: config.worker
      ? createNodeWorkerPlacement(runtime, toWorkerUrl(config.worker))
      : undefined,
    errorMessage: config.errorMessage,
    openStore: framework.openStore,
    *sampling() {
      const { model, provider } = yield* runtime.fromPromise(() =>
        createPiAiCatalogProvider(runtime, config.model, process.env.OPENAI_BASE_URL ?? null),
      );
      return createProviderChatSampling(model, provider);
    },
    decide: config.decisionModel
      ? function* () {
          const { provider } = yield* runtime.fromPromise(() =>
            createPiAiCatalogDecisionProvider(
              runtime,
              config.decisionModel!,
              process.env.OPENAI_BASE_URL ?? null,
            ),
          );
          return provider;
        }
      : framework.decide
        ? function* () {
            return framework.decide!;
          }
        : undefined,
  });
}
