import { defineChatAppProgram } from "./chat-program.ts";
import type { ChatSampling } from "@sweatpan.ts/chat";
import { createChatConversation } from "./chat-conversation.ts";
import { createChatRun } from "./chat-run.ts";
import type { Runtime } from "@sweatpan.ts/runtime";
import { defineAgent } from "./define-agent.ts";
import { collectAuthoredTools } from "./tool-catalog.ts";
import { createChatHttpServer } from "./http-handlers.ts";
import type { ChatApp, ChatAppConfig } from "./contracts.ts";

/** Assemble chat execution with two owners. `handlers` run commands in the app's
 * server scope until `close`; `createRun` runs one in the caller's scope (for example
 * a CLI). Setup runs in the command scope; store cleanup must be registered by
 * openStore. Reads never acquire sampling or a Guest. Route authorization remains
 * the caller's responsibility. */
export function createChatApp<Y>(runtime: Runtime<Y>, config: ChatAppConfig<Y>): ChatApp<Y> {
  const agent = defineAgent({ tools: config.tools });
  const contracts = [...collectAuthoredTools(config.tools).values()];
  const program = defineChatAppProgram(config.id);
  const createRun: ChatApp<Y>["createRun"] = (thread, input) => {
    return createChatRun(runtime, {
      thread,
      command: input,
      errorMessage: config.errorMessage,
      *execute(command, textDeltas) {
        // Resolve mutation credentials before opening storage or admitting a turn.
        let sampling: ChatSampling<Y> = {
          *stream() {
            throw new Error("Read cannot sample");
          },
        };
        if (command !== null) {
          const rawSampling = yield* config.sampling();
          if (config.samplingMiddleware?.length) {
            const api = runtime.composition.createApi<ChatSampling<Y>>(
              `${config.id}:sampling`,
              rawSampling,
            );
            for (const layer of config.samplingMiddleware) {
              yield* api.around(layer);
            }
            sampling = api.operations;
          } else {
            sampling = rawSampling;
          }
        }
        const store = yield* config.openStore();
        const configured = config.effects;
        const installers = typeof configured === "function" ? [configured] : (configured ?? []);
        const conversation = createChatConversation(runtime, {
          name: config.id,
          conversation: JSON.stringify([config.id, thread]),
          thread,
          program,
          systemMessage: { role: "system", content: config.system },
          tools: contracts,
          store,
          bindTurn(journal) {
            return agent.bind(runtime, program, {
              journal,
              placement: config.placement,
              sampling,
              textDeltas,
              *installEffects(effects) {
                for (const installer of installers) {
                  yield* installer({ effects, sampling });
                }
              },
            });
          },
        });
        if (config.configureConversation) {
          yield* config.configureConversation(conversation);
        }
        if (command?.type === "message") {
          yield* conversation.operations.submit(command);
        } else if (command?.type === "answer") {
          yield* conversation.operations.answer(command);
        } else if (command?.type === "continue") {
          yield* conversation.operations.continue(command.root);
        }
        return yield* conversation.operations.read();
      },
    });
  };
  const server = createChatHttpServer(runtime, { createRun }, config.projectEvents);
  return { program, createRun, handlers: server.handlers, close: () => server.close() };
}
