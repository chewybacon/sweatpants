import type { StandardSchemaV1 } from "@standard-schema/spec";
import { defineEffect } from "@sweatpan.ts/core";
import {
  DecisionError,
  validateDecisionRequest,
  validateDecisionResult,
  type DecisionRequest,
  type DecisionResult,
} from "@sweatpan.ts/providers";

function standardSchema<T>(validate: (value: unknown) => T): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "sweatpants",
      validate(value) {
        try {
          return { value: validate(value) };
        } catch (error) {
          return {
            issues: [{ message: error instanceof Error ? error.message : String(error) }],
          };
        }
      },
    },
  };
}

const decisionRequestSchema = standardSchema<DecisionRequest>((value) => {
  if (!value || typeof value !== "object" || !("question" in value)) {
    throw new DecisionError("decision_request_invalid", "Invalid decision request shape");
  }
  return validateDecisionRequest(value as DecisionRequest);
});

const decisionResultSchema = standardSchema<DecisionResult>((value) => {
  if (!value || typeof value !== "object" || !("answer" in value) || !("source" in value)) {
    throw new DecisionError("decision_response_invalid", "Invalid decision response shape");
  }
  return value as DecisionResult;
});

/** Built-in durable effect backing `defineTool(...).decides()` / `ctx.decide(...)`.
 * Only canonical JSON decision requests/results cross the journal. */
export const toolDecision = defineEffect({
  key: "sweatpants/tool-decision/1",
  context: decisionRequestSchema,
  response: decisionResultSchema,
  resolve: (request, raw): DecisionResult => validateDecisionResult(request, raw),
});
