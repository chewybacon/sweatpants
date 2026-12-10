import { z } from "zod";
import type { Operation } from "@standard-durability/core";
import type { ClassifierContext, ClassifierQuestion, ImageContent } from "@earendil-works/pi-ai";
import {
  DecisionError,
  validateDecisionRequest,
  validateDecisionResult,
  type ChatImageContentPart,
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionQuestion,
  type DecisionRequest,
  type DecisionResult,
} from "@sweatpan.ts/providers";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { PiAiDecisionProviderOptions } from "./contracts.ts";
import { decodeUsage, usageSchema } from "./decode.ts";

const classifierAnswerSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    choice: z.string(),
    confidence: z.number().finite(),
    probabilities: z.record(z.string(), z.number().finite()),
  }),
  z.object({
    type: z.literal("score"),
    score: z.number().finite(),
    confidence: z.number().finite(),
  }),
  z.object({
    type: z.literal("bool"),
    probability: z.number().finite(),
  }),
]);

const classifierResultSchema = z.object({
  api: z.string(),
  provider: z.string(),
  model: z.string(),
  answers: z.record(z.string(), classifierAnswerSchema),
  usage: usageSchema.optional(),
  stopReason: z.enum(["stop", "error", "aborted"]),
  errorMessage: z.string().optional(),
});

function encodeImages(
  images: readonly ChatImageContentPart[] | undefined,
  supportedInputs: readonly string[],
): ImageContent[] | undefined {
  if (!images || images.length === 0) {
    return undefined;
  }
  if (!supportedInputs.includes("image")) {
    throw new DecisionError(
      "decision_request_invalid",
      "Selected classifier model does not accept image input",
    );
  }
  return images.map((part) => {
    if (part.source.type !== "data" || part.metadata !== null) {
      throw new DecisionError(
        "decision_request_invalid",
        "Pi-ai classifier images require inline base64 data and null metadata",
      );
    }
    return {
      type: "image",
      data: part.source.value,
      mimeType: part.source.mimeType,
    };
  });
}

function toClassifierQuestion(question: DecisionQuestion): {
  readonly wire: ClassifierQuestion;
  readonly choiceMap?: ReadonlyMap<string, string>;
} {
  if (question.type === "choice") {
    // Stable synthetic keys preserve authored choice order and avoid JS object-key reordering.
    const entries: [string, string][] = [];
    const choiceMap = new Map<string, string>();
    for (const [index, choice] of question.choices.entries()) {
      const key = `option_${index}`;
      entries.push([
        key,
        choice.description ? `${choice.value}: ${choice.description}` : choice.value,
      ]);
      choiceMap.set(key, choice.value);
    }
    return {
      wire: {
        type: "choice",
        instructions: question.instructions,
        criteria: Object.fromEntries(entries),
      },
      choiceMap,
    };
  }
  if (question.type === "score") {
    return {
      wire: {
        type: "score",
        instructions: question.instructions,
        criteria: [...question.criteria],
      },
    };
  }
  return {
    wire: {
      type: "bool",
      instructions: question.instructions,
      criteria: { true: question.criteria.true, false: question.criteria.false },
    },
  };
}

/** Structured classifier adapter over pi-ai's `classify()`. Supports `choice`, `score`,
 * and `bool` questions (plus inline images when the classifier model accepts them).
 * Never silently emulates classification through chat sampling. */
export function createPiAiDecisionProvider<Y>(
  runtime: Runtime<Y>,
  options: PiAiDecisionProviderOptions,
): DecisionProvider<Y> {
  const model = structuredClone(options.model);
  const classify = options.classify;
  const apiKey = options.apiKey;

  return {
    *decide(request: DecisionRequest): Operation<DecisionResult, Y> {
      const checked = validateDecisionRequest(structuredClone(request));
      const images = encodeImages(checked.images, model.input);
      const { wire, choiceMap } = toClassifierQuestion(checked.question);
      const context: ClassifierContext = {
        state: { input: checked.input },
        questions: { decision: wire },
      };
      if (images) {
        context.images = images;
      }

      const result = yield* runtime.composition.catchError(
        () =>
          runtime.fromPromise((signal) =>
            classify(structuredClone(model), context, { apiKey, signal, maxRetries: 0 }),
          ),
        function* (error) {
          if (error instanceof DecisionError) {
            throw error;
          }
          throw new DecisionError(
            "decision_provider_failed",
            error instanceof Error ? error.message : "Decision provider request failed",
            { cause: error },
          );
        },
      );
      const parsed = classifierResultSchema.safeParse(result);
      if (!parsed.success) {
        throw new DecisionError(
          "decision_response_invalid",
          "Invalid pi-ai classifier response shape",
        );
      }
      const wireResult = parsed.data;
      if (wireResult.stopReason !== "stop") {
        throw new DecisionError(
          "decision_provider_failed",
          wireResult.errorMessage ?? "Decision provider did not complete the request",
        );
      }
      const wireAnswer = wireResult.answers.decision;
      if (!wireAnswer) {
        throw new DecisionError(
          "decision_response_invalid",
          "Decision provider returned no answer for decision question",
        );
      }

      let answer: DecisionAnswer;
      if (checked.question.type === "choice") {
        if (wireAnswer.type !== "choice" || !choiceMap) {
          throw new DecisionError("decision_response_invalid", "Expected a choice answer");
        }
        const selected = choiceMap.get(wireAnswer.choice);
        if (!selected) {
          throw new DecisionError(
            "decision_response_invalid",
            "Unknown choice returned by decision provider",
          );
        }
        const probabilities = Object.entries(wireAnswer.probabilities).map(([key, probability]) => {
          const value = choiceMap.get(key);
          if (!value) {
            throw new DecisionError(
              "decision_response_invalid",
              "Unknown option in decision distribution",
            );
          }
          return { value, probability };
        });
        answer = {
          type: "choice",
          choice: selected,
          confidence: wireAnswer.confidence,
          probabilities,
        };
      } else if (checked.question.type === "score") {
        if (wireAnswer.type !== "score") {
          throw new DecisionError("decision_response_invalid", "Expected a score answer");
        }
        answer = {
          type: "score",
          score: wireAnswer.score,
          confidence: wireAnswer.confidence,
        };
      } else {
        if (wireAnswer.type !== "bool") {
          throw new DecisionError("decision_response_invalid", "Expected a bool answer");
        }
        answer = {
          type: "bool",
          probability: wireAnswer.probability,
        };
      }

      return validateDecisionResult(checked, {
        answer,
        source: {
          api: wireResult.api,
          provider: wireResult.provider,
          model: wireResult.model,
          responseModel: null,
        },
        usage: wireResult.usage === undefined ? null : decodeUsage(wireResult.usage),
      });
    },
  };
}
