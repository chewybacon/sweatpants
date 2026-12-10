import type { Operation, Outcome } from "@standard-durability/core";
import type { ModelInfo, ModelProvider } from "@sweatpan.ts/providers";
import type { Stream } from "@sweatpan.ts/runtime";
import type {
  ChatLoopRequest,
  ChatLoopSample,
  ChatSampling,
  ChatSamplingError,
} from "./contracts.ts";
import { prepareChatInference } from "./inference.ts";

/** Drain a stream-first ChatSampling call to its terminal Outcome, optionally observing deltas. */
export function* drainSample<Y, Sample extends ChatLoopSample = ChatLoopSample>(
  stream: Stream<string, Outcome<Sample, ChatSamplingError>, Y>,
  onDelta?: (delta: string) => void,
): Operation<Outcome<Sample, ChatSamplingError>, Y> {
  const subscription = yield* stream;
  while (true) {
    const item = yield* subscription.next();
    if (item.done) {
      return item.value;
    }
    if (item.value) {
      onDelta?.(item.value);
    }
  }
}

/** Sample a single prompt through a stream-first ChatSampling capability and extract text.
 * Preserves policy denials as typed Outcome errors; provider/transport failures propagate. */
export function* sampleText<Y, Sample extends ChatLoopSample = ChatLoopSample>(
  sampling: ChatSampling<Y, Sample>,
  prompt: string,
): Operation<Outcome<string, ChatSamplingError>, Y> {
  const result = yield* drainSample(
    sampling.stream({
      round: 0,
      tools: [],
      history: [{ role: "user", content: prompt }],
    }),
  );
  if (!result.ok) {
    return result;
  }
  return {
    ok: true as const,
    value: result.value.response.message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join(""),
  };
}

/** Lift a single-result sample operation into a Stream with no intermediate text deltas. */
export function singleSampleStream<T, Y>(work: () => Operation<T, Y>): Stream<string, T, Y> {
  return {
    *[Symbol.iterator]() {
      const value = yield* work();
      return {
        *next() {
          return { done: true as const, value };
        },
      };
    },
  };
}

/** Stream-first provider sampling. Exposes pull-driven text deltas with the complete Outcome as Close. */
export function createProviderChatSampling<Y>(
  model: ModelInfo,
  provider: ModelProvider<Y>,
): ChatSampling<Y> {
  return {
    stream(request: ChatLoopRequest) {
      return {
        *[Symbol.iterator]() {
          const inference = prepareChatInference({
            model,
            history: request.history,
            tools: request.tools,
            options: {
              toolChoice: request.tools.length ? "auto" : "none",
              maxTokens: Math.min(model.maxOutputTokens ?? 2048, 2048),
              ...request.options,
            },
          });
          const source = yield* provider.stream(inference.request);
          return {
            *next() {
              while (true) {
                const item = yield* source.next();
                if (item.done) {
                  return {
                    done: true as const,
                    value: { ok: true as const, value: { model, response: item.value } },
                  };
                }
                if (item.value.type === "text-delta" && item.value.delta) {
                  return { done: false as const, value: item.value.delta };
                }
              }
            },
          };
        },
      };
    },
  };
}
