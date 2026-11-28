import {
  createChatApp,
  type ChatApp,
  type ChatAppConfig,
  type ChatAppSetup,
} from "@sweatpan.ts/agent";
import type { ChatSampling } from "@sweatpan.ts/chat";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import type { DatabaseSync } from "node:sqlite";

type BaseConfig<Y> = Pick<
  ChatAppConfig<Y>,
  "id" | "system" | "tools" | "errorMessage" | "placement"
>;

/** Test-owned SQLite lifetime around the public portable app assembly. */
export function createAcceptanceChatApp<Y>(
  runtime: Runtime<Y>,
  config: BaseConfig<Y>,
  open: () => DatabaseSync,
  sampling: () => Promise<ChatSampling<Y>>,
  setup?: ChatAppSetup<Y>,
): ChatApp<Y> {
  const base: ChatAppConfig<Y> = {
    id: config.id,
    system: config.system,
    tools: config.tools,
    placement: config.placement,
    errorMessage: config.errorMessage,
    *openStore() {
      const db = open();
      yield* runtime.composition.ensure(function* () {
        db.close();
      });
      return createSqliteConversationStore<Y>({
        connection: createNodeSqliteConnection(db),
        serializer: v8Serializer,
      });
    },
    *sampling() {
      return yield* runtime.fromPromise(sampling);
    },
  };
  return createChatApp(runtime, base, setup);
}
