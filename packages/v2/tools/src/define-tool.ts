import { z } from "zod";
import { assertUniqueElicitIds } from "./elicit-support.ts";
import { toolSample } from "./sampling.ts";
import { toolDecision, toolDecisionFailureSchema } from "./decision.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation, Outcome } from "@standard-durability/core";
import { defineEffect, type EffectDefinition } from "@sweatpan.ts/core";
import { DecisionError, type DecisionRequest } from "@sweatpan.ts/providers";
import type {
  ToolBuilder,
  ToolContext,
  ToolDecider,
  ToolDefinition,
  ToolSampler,
} from "./contracts/authoring.ts";

const authoredTools = new WeakSet<object>();

type AuthoredTool = ToolDefinition<
  StandardSchemaV1,
  Record<string, EffectDefinition>,
  Record<string, EffectDefinition>,
  unknown
>;

/** Recognize definitions produced by defineTool, not arbitrary effect properties. */
export function isAuthoredTool(effect: EffectDefinition): effect is AuthoredTool {
  return authoredTools.has(effect);
}

interface ToolMetadataBuilder {
  /** Declare the default model-facing name, separate from the versioned durable `id`. */
  named(name: string): ToolMetadataBuilder;
  /** Set the model-facing description. */
  description(text: string): ToolMetadataBuilder;
  /** Set the schema converting caller input to the body's normalized input. */
  parameters<S extends StandardSchemaV1>(schema: S): ToolBuilder<S>;
}

/**
 * Declare a callable tool and infer its result from an evaluator-owned body.
 * This creates no runtime or grant. Definitions retain schemas, elicitations,
 * and executable bodies. In Vite apps, `@sweatpan.ts/vite` strips server bodies,
 * capabilities, and sampling from client builds automatically so browser UIs can
 * import the same tool definition (relying only on `id`, `name`, `description`,
 * `context`, and `elicits`).
 */
export function defineTool(id: string): ToolMetadataBuilder {
  return metadataBuilder(id);
}

function metadataBuilder(
  id: string,
  modelName?: string,
  description?: string,
): ToolMetadataBuilder {
  return Object.freeze({
    named(name: string) {
      return metadataBuilder(id, name, description);
    },
    description(text: string) {
      return metadataBuilder(id, modelName, text);
    },
    parameters<S extends StandardSchemaV1>(schema: S): ToolBuilder<S> {
      return builder(id, schema, Object.freeze({}), Object.freeze({}), modelName, description);
    },
  });
}

function* runToolSample(request: { prompt: string; schema?: z.ZodType; maxTokens?: number }) {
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
  const answer = yield* toolSample.call(payload);
  if (!answer.ok) {
    throw new Error("Tool sampling failed", { cause: answer.error });
  }
  return request.schema ? request.schema.parse(answer.value) : z.string().parse(answer.value);
}

function* runToolDecision(request: DecisionRequest) {
  const answer = yield* toolDecision.call(request);
  if (!answer.ok) {
    // Settled provider failures cross the journal as data; rethrow them as the same
    // catchable `DecisionError` (with billed usage) on every live run and replay.
    const failure = toolDecisionFailureSchema.safeParse(answer.error);
    if (!failure.success) {
      throw new Error("Tool decision failed", { cause: answer.error });
    }
    const { code, message, ...options } = failure.data;
    throw new DecisionError(code, message, options);
  }
  return answer.value;
}

function builder<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  Sampled extends boolean = false,
  Decided extends boolean = false,
>(
  id: string,
  schema: S,
  capabilities: D,
  elicits: L,
  modelName?: string,
  description?: string,
  sampled = false,
  decided = false,
): ToolBuilder<S, D, L, Sampled, Decided> {
  const api = Object.freeze({
    capabilities<const Next extends Record<string, EffectDefinition>>(definitions: Next) {
      for (const key of Object.keys(definitions)) {
        if (Object.hasOwn(capabilities, key)) {
          throw new Error(`Duplicate tool capability: ${key}`);
        }
      }
      return builder(
        id,
        schema,
        Object.freeze({ ...capabilities, ...definitions }),
        elicits,
        modelName,
        description,
        sampled,
        decided,
      );
    },
    elicits<const Next extends Record<string, EffectDefinition>>(definitions: Next) {
      for (const key of Object.keys(definitions)) {
        if (Object.hasOwn(elicits, key)) {
          throw new Error(`Duplicate tool elicitation: ${key}`);
        }
      }
      const merged = Object.freeze({ ...elicits, ...definitions });
      // Requests carry effect IDs, so each must name exactly one alias.
      assertUniqueElicitIds(merged);
      return builder(id, schema, capabilities, merged, modelName, description, sampled, decided);
    },
    samples() {
      if (sampled || Object.hasOwn(capabilities, "sample")) {
        throw new Error("Reserved sampling capability");
      }
      return builder(
        id,
        schema,
        Object.freeze({ ...capabilities, sample: toolSample }),
        elicits,
        modelName,
        description,
        true,
        decided,
      );
    },
    decides() {
      if (decided || Object.hasOwn(capabilities, "decide")) {
        throw new Error("Reserved decision capability");
      }
      return builder(
        id,
        schema,
        Object.freeze({ ...capabilities, decide: toolDecision }),
        elicits,
        modelName,
        description,
        sampled,
        true,
      );
    },
    execute<R>(
      body: <Y>(
        input: StandardSchemaV1.InferOutput<S>,
        ctx: ToolContext<D, L, Y> & ToolSampler & ToolDecider,
      ) => Operation<R, any>,
    ): ToolDefinition<S, D, L, R> {
      const effect = defineEffect({ key: id, context: schema }, function* (): Operation<
        Outcome<R, never>,
        never
      > {
        throw new Error("Tool body requires Guest acquisition");
      });
      const wrappedBody: ToolDefinition<S, D, L, R>["body"] =
        sampled || decided
          ? function* (input, ctx) {
              const nextCtx: Record<string, unknown> = { ...ctx };
              if (sampled) {
                nextCtx.sample = runToolSample;
              }
              if (decided) {
                nextCtx.decide = runToolDecision;
              }
              return yield* body(input, nextCtx as never);
            }
          : (body as ToolDefinition<S, D, L, R>["body"]);
      const tool = Object.freeze({
        id: effect.id,
        name: modelName,
        description,
        context: schema,
        call: effect.call,
        capabilities,
        elicits,
        body: wrappedBody,
      });
      authoredTools.add(tool);
      return tool;
    },
  });
  // Runtime builder enforces duplicate `.samples()` / `.decides()` and composes in any order;
  // type-level Sampled/Decided flags mirror those states without duplicating the interface.
  return api as unknown as ToolBuilder<S, D, L, Sampled, Decided>;
}
