import { z } from "zod";
import type { Operation } from "@standard-durability/core";
import type { ChatHistoryMessage, ChatLoopResult, ChatSampling } from "@sweatpan.ts/chat";
import { createChatConversation, defineChatProgram } from "@sweatpan.ts/chat-host";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import { createChatAgUiRun } from "@sweatpan.ts/protocols-ag-ui";
import { createChatHttpHandlers } from "@sweatpan.ts/protocols-http";
import type { Runtime } from "@sweatpan.ts/runtime";
import { isAuthoredTool } from "@sweatpan.ts/tools";
import { defineAgent } from "./define-agent.ts";
import type {
  ChatApp,
  ChatAppConfig,
  ChatAppSetup,
  ChatAppSetupContext,
  ChatRun,
  ChatRunAdapter,
  DefaultChatRun,
} from "./contracts.ts";

const turnInput = z.object({
  prompt: z.string(),
  history: z.custom<readonly ChatHistoryMessage[]>(Array.isArray),
});

/** Default no-op setup for plain chat and tools requiring no installed capabilities. */
export function* defaultChatAppSetup<Y>(_context: ChatAppSetupContext<Y>): Operation<void, Y> {}

/** Assemble request-owned chat execution. Setup runs in the command scope; store
 * cleanup must be registered by openStore. Reads never acquire sampling or a Guest.
 * Route authorization remains the caller's responsibility. */
export function createChatApp<Y, Run extends ChatRun<Y>>(
  runtime: Runtime<Y>,
  config: ChatAppConfig<Y> & ChatRunAdapter<Y, Run>,
  setup?: ChatAppSetup<Y>,
): ChatApp<Y, Run>;
export function createChatApp<Y>(
  runtime: Runtime<Y>,
  config: ChatAppConfig<Y> & { createRun?: never },
  setup?: ChatAppSetup<Y>,
): ChatApp<Y>;
export function createChatApp<Y, Run extends ChatRun<Y>>(
  runtime: Runtime<Y>,
  config: ChatAppConfig<Y> & Partial<ChatRunAdapter<Y, Run>>,
  setup?: ChatAppSetup<Y>,
): ChatApp<Y, Run | DefaultChatRun<Y>>;
export function createChatApp<Y>(
  runtime: Runtime<Y>,
  config: ChatAppConfig<Y> & Partial<ChatRunAdapter<Y, ChatRun<Y>>>,
  setup: ChatAppSetup<Y> = defaultChatAppSetup,
): ChatApp<Y, ChatRun<Y>> {
  const tools = config.tools.map((entry) => ("tool" in entry ? entry.tool : entry));
  const agent = defineAgent({ tools: config.tools });
  const contracts = [
    ...tools,
    ...tools.flatMap((tool) => Object.values(tool.capabilities).filter(isAuthoredTool)),
  ];
  const program = defineChatProgram<ChatLoopResult>({
    id: config.id,
    history(value) {
      const { history, prompt } = turnInput.parse(value);
      return [...history, { role: "user", content: prompt }];
    },
    toolResult(value) {
      return { content: typeof value === "string" ? value : JSON.stringify(value), isError: false };
    },
    result: (value) => value,
  });
  const adapter = config.createRun?.bind(config) ?? createChatAgUiRun;
  const createRun: ChatApp<Y, ChatRun<Y>>["createRun"] = (thread, input) =>
    adapter(runtime, {
      thread,
      command: input,
      *execute(command, publishText) {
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
              sampling,
              onText: publishText,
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
  return { program, createRun, handlers: createChatHttpHandlers(runtime, { createRun }) };
}
