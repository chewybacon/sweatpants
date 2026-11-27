import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createProviderChatSampling } from "@sweatpan.ts/chat";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { createRuntime, type EffectionYield } from "@sweatpan.ts/runtime-effection";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { createChatApp, defaultChatAppSetup } from "./chat-app.ts";
import type {
  ChatApp,
  ChatAppSetup,
  ChatRun,
  ChatRunAdapter,
  DefaultChatRun,
  NodeChatAppConfig,
} from "./contracts.ts";

export type { NodeChatAppConfig } from "./contracts.ts";

/** Effection/SQLite/Pi preset. Each executing run owns a fresh database connection
 * closed on success, failure or cancellation. Provider credentials are resolved
 * before mutation storage opens; GET remains read only. */
export function createNodeChatApp<Run extends ChatRun<EffectionYield>>(
  config: NodeChatAppConfig & ChatRunAdapter<EffectionYield, Run>,
  setup?: ChatAppSetup<EffectionYield>,
): ChatApp<EffectionYield, Run>;
export function createNodeChatApp(
  config: NodeChatAppConfig & { createRun?: never },
  setup?: ChatAppSetup<EffectionYield>,
): ChatApp<EffectionYield>;
export function createNodeChatApp<Run extends ChatRun<EffectionYield>>(
  config: NodeChatAppConfig & Partial<ChatRunAdapter<EffectionYield, Run>>,
  setup?: ChatAppSetup<EffectionYield>,
): ChatApp<EffectionYield, Run | DefaultChatRun<EffectionYield>>;
export function createNodeChatApp(
  config: NodeChatAppConfig & Partial<ChatRunAdapter<EffectionYield, ChatRun<EffectionYield>>>,
  setup: ChatAppSetup<EffectionYield> = defaultChatAppSetup,
): ChatApp<EffectionYield, ChatRun<EffectionYield>> {
  const runtime = createRuntime();
  return createChatApp(
    runtime,
    {
      id: config.id,
      system: config.system,
      tools: config.tools,
      createRun: config.createRun?.bind(config),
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
      *sampling(publishText) {
        const { model, provider } = yield* runtime.fromPromise(() =>
          createPiAiCatalogProvider(runtime, config.model, process.env.OPENAI_BASE_URL ?? null),
        );
        return createProviderChatSampling(model, provider, publishText);
      },
    },
    setup,
  );
}
