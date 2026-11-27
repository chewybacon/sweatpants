import type { ModelInfo, ModelProvider } from "@sweatpan.ts/providers";
import type { ChatSampling } from "./contracts.ts";
import { prepareChatInference } from "./inference.ts";

/** Adapt a provider stream to a durable chat sample. */
export function createProviderChatSampling<Y>(
  model: ModelInfo,
  provider: ModelProvider<Y>,
  onText: (snapshot: string) => void = () => {},
): ChatSampling<Y> {
  return {
    *sample(request) {
      const inference = prepareChatInference({
        model,
        history: request.history,
        tools: request.tools,
        options: {
          toolChoice: request.tools.length ? "auto" : "none",
          maxTokens: Math.min(model.maxOutputTokens ?? 2048, 2048),
        },
      });
      // SDKs may reuse a mutable partial message across buffered events. Rebuild
      // each text block from its event, not a partial that may already be ahead.
      const blocks: string[] = [];
      const stream = yield* provider.stream(inference.request);
      while (true) {
        const item = yield* stream.next();
        if (item.done) {
          return { ok: true, value: { model, response: item.value } };
        }
        const event = item.value;
        if (event.type === "text-delta" || event.type === "text-end") {
          blocks[event.contentIndex] =
            event.type === "text-end"
              ? event.content
              : (blocks[event.contentIndex] ?? "") + event.delta;
          onText(blocks.join(""));
        }
      }
    },
  };
}
