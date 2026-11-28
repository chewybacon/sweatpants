import { defineChatAppProgram } from "./chat-program.ts";
import type { Operation } from "@standard-durability/core";
import type { ChatSampling } from "@sweatpan.ts/chat";
import { createChatConversation, createChatRun } from "@sweatpan.ts/chat-host";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import type { Runtime } from "@sweatpan.ts/runtime";
import { defineAgent } from "./define-agent.ts";
import { collectAuthoredTools } from "./tool-catalog.ts";
import { createChatHttpHandlers } from "./http-handlers.ts";
import type { ChatApp, ChatAppConfig, ChatAppSetup, ChatAppSetupContext } from "./contracts.ts";

/** Default no-op setup for plain chat and tools requiring no installed capabilities. */
export function* defaultChatAppSetup<Y>(_context: ChatAppSetupContext<Y>): Operation<void, Y> {}

/** Assemble request-owned chat execution. Setup runs in the command scope; store
 * cleanup must be registered by openStore. Reads never acquire sampling or a Guest.
 * Route authorization remains the caller's responsibility. */
export function createChatApp<Y>(
  runtime: Runtime<Y>,
  config: ChatAppConfig<Y>,
  setup: ChatAppSetup<Y> = defaultChatAppSetup,
): ChatApp<Y> {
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
          sampling = yield* config.sampling();
        }
        const store = yield* config.openStore();
        const installers: ((effects: EffectCapabilities<Y>) => Operation<void, Y>)[] = [];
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
                  yield* installer(effects);
                }
              },
            });
          },
        });
        yield* setup({
          conversation,
          sampling,
          installEffects(installer) {
            installers.push(installer);
          },
        });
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
  return { program, createRun, handlers: createChatHttpHandlers(runtime, { createRun }) };
}
