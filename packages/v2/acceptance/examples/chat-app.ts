import { createChatApp, type ChatAppConfig, type ChatAppSetup } from "@sweatpan.ts/agent";
import type { ChatSampling } from "@sweatpan.ts/chat";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import type { DatabaseSync } from "node:sqlite";

/** Test-owned SQLite lifetime around the public portable app assembly. */
export function createAcceptanceChatApp<Y>(
  runtime: Runtime<Y>,
  config: Pick<ChatAppConfig<Y>, "id" | "system" | "tools">,
  open: () => DatabaseSync,
  sampling: (publish: (text: string) => void) => Promise<ChatSampling<Y>>,
  setup?: ChatAppSetup<Y>,
) {
  return createChatApp(
    runtime,
    {
      ...config,
      *openStore() {
        const db = open();
        yield* runtime.composition.ensure(function* () {
          db.close();
        });
        return createSqliteConversationStore({
          connection: createNodeSqliteConnection(db),
          serializer: v8Serializer,
        });
      },
      *sampling(publish) {
        return yield* runtime.fromPromise(() => sampling(publish));
      },
    },
    setup,
  );
}
