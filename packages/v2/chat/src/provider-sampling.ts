import { z } from "zod";
import type { Operation, Outcome } from "@standard-durability/core";
import type {
  JsonObject,
  ModelGenerationOptions,
  ModelInfo,
  ModelProvider,
} from "@sweatpan.ts/providers";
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

/** Reusable `ToolSampleHandler` backed by any `ChatSampling` implementation.
 * Used identically by `createChatApp`, `createToolHost`, and `configureFramework` so Direct,
 * Agent, and MCP hosts share the exact same structured-output (`responseFormat`), truncation
 * (`truncated`), fence-stripping, and `invalid-json` semantics. */
export function createToolSampleHandler<Y, Sample extends ChatLoopSample = ChatLoopSample>(
  sampling: ChatSampling<Y, Sample>,
): (request: {
  readonly prompt: string;
  readonly schema?: Record<string, unknown>;
  readonly maxTokens?: number;
}) => Operation<Outcome<z.util.JSONType, unknown>, Y> {
  return function* ({ prompt, schema, maxTokens }) {
    const requestOptions: {
      toolChoice: "none";
      maxTokens?: number;
      responseFormat?: ModelGenerationOptions["responseFormat"];
    } = { toolChoice: "none" };
    if (maxTokens !== undefined) {
      requestOptions.maxTokens = maxTokens;
    }
    if (schema) {
      requestOptions.responseFormat = {
        type: "json_schema",
        name: "tool_sample",
        schema: schema as JsonObject,
      };
    }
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
    if (result.value.response.stopReason === "length") {
      return {
        ok: false as const,
        error: {
          code: "truncated",
          message: "Structured tool sample output was truncated at the token limit",
        },
      };
    }
    const stripped = text
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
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
