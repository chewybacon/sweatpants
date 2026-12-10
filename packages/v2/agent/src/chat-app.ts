import { z } from "zod";
import { defineChatAppProgram } from "./chat-program.ts";
import { drainSample, limitChatRounds, type ChatSampling } from "@sweatpan.ts/chat";
import type { DecisionProvider, JsonObject } from "@sweatpan.ts/providers";
import { createChatConversation } from "./chat-conversation.ts";
import { createChatRun } from "./chat-run.ts";
import type { Runtime } from "@sweatpan.ts/runtime";
import { toolDecision, toolSample } from "@sweatpan.ts/tools/internal";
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
        let decisionProvider: DecisionProvider<Y> | undefined;
        if (command !== null) {
          const rawSampling = yield* config.sampling();
          const layers = [
            ...(config.maxRounds !== undefined ? [limitChatRounds<Y>(config.maxRounds)] : []),
            ...(config.samplingMiddleware ?? []),
          ];
          if (layers.length) {
            const api = runtime.composition.createApi<ChatSampling<Y>>(
              `${config.id}:sampling`,
              rawSampling,
            );
            for (const layer of layers) {
              yield* api.around(layer);
            }
            sampling = api.operations;
          } else {
            sampling = rawSampling;
          }
          if (config.decide) {
            decisionProvider = yield* config.decide();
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
                // Default tool sampling uses the app's configured model privately (never published as chat text).
                // Structured requests pass `responseFormat` natively through `ChatSampling`.
                // User installers run after and may override toolSample/toolDecision explicitly.
                yield* effects.install(toolSample, function* ({ prompt, schema }) {
                  const requestOptions = schema
                    ? {
                        toolChoice: "none" as const,
                        responseFormat: {
                          type: "json_schema" as const,
                          name: "tool_sample",
                          schema: schema as JsonObject,
                        },
                      }
                    : { toolChoice: "none" as const };
                  const result = yield* drainSample(
                    sampling.stream({
                      round: 0,
                      tools: [],
                      history: [{ role: "user", content: prompt }],
                      options: requestOptions,
                    }),
                  );
                  if (!result.ok) {
                    return result;
                  }
                  const text = result.value.response.message.content
                    .filter((part) => part.type === "text")
                    .map((part) => part.text)
                    .join("");
                  if (!schema) {
                    return { ok: true as const, value: text };
                  }
                  const stripped = text
                    .trim()
                    .replace(/^\`\`\`(?:json)?\s*/i, "")
                    .replace(/\s*\`\`\`$/, "");
                  try {
                    return { ok: true as const, value: z.json().parse(JSON.parse(stripped)) };
                  } catch (error) {
                    return {
                      ok: false as const,
                      error: {
                        code: "invalid-json",
                        message: error instanceof Error ? error.message : String(error),
                      },
                    };
                  }
                });
                if (decisionProvider) {
                  const decider = decisionProvider;
                  yield* effects.install(toolDecision, function* (request) {
                    const result = yield* decider.decide(request);
                    return { ok: true as const, value: result };
                  });
                }
                for (const installer of installers) {
                  yield* installer({ effects });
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
          yield* conversation.operations.respond({
            root: command.root,
            execution: command.execution,
            grant: command.grant,
            outcome: { ok: true, value: command.value },
          });
        } else if (command?.type === "decline") {
          yield* conversation.operations.respond({
            root: command.root,
            execution: command.execution,
            grant: command.grant,
            outcome: { ok: false, error: command.error },
          });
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
