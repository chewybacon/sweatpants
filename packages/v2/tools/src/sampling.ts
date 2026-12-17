import type { Outcome } from "@standard-durability/core";
import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";

// Only data crosses the journal.
export const toolSample = defineEffect({
  key: "sweatpants/tool-sample/1",
  context: z.object({
    prompt: z.string(),
    schema: z.record(z.string(), z.unknown()).optional(),
    maxTokens: z.number().int().positive().optional(),
  }),
  response: z.json(),
});

type Sample = { prompt: string; schema?: z.ZodType; maxTokens?: number };
export function* runToolSample(request: Sample, register?: (schema: z.ZodType) => void) {
  const payload: {
    prompt: string;
    schema?: Record<string, unknown>;
    maxTokens?: number;
  } = { prompt: request.prompt };
  if (request.schema) {
    payload.schema = z.toJSONSchema(request.schema, { io: "input" });
  }
  if (request.maxTokens !== undefined) {
    payload.maxTokens = request.maxTokens;
  }
  const schema = request.schema ?? z.string();
  register?.(schema);
  const answer = yield* toolSample.call(payload);
  if (!answer.ok) {
    throw new Error("Tool sampling failed", { cause: answer.error });
  }
  // Remote placements and older journals contain raw provider data.
  return "validated" in answer && answer.validated === true
    ? answer.value
    : schema.parse(answer.value);
}

/** A local guest owns at most one pending operation. Keep the parser with
 * that incarnation and commit its resolved result in the delivery transaction.
 * Replaying a sample registers the parser but never invokes it. */
export function createNativeSampler() {
  let current: z.ZodType | undefined;
  return {
    sample(request: Sample) {
      return runToolSample(request, (schema) => {
        current = schema;
      });
    },
    accept(delivery: Outcome<unknown, string>): Outcome<unknown, string> {
      if (!current || !delivery.ok) {
        return delivery;
      }
      const answer = delivery.value as Outcome<unknown, unknown>;
      if (!answer.ok) {
        return delivery;
      }
      try {
        const value = current.parse(answer.value);
        return { ok: true, value: { ok: true, value, validated: true } };
      } catch {
        return { ok: true, value: { ok: false, error: "Invalid sample response" } };
      } finally {
        current = undefined;
      }
    },
  };
}
