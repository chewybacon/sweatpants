import { z } from "zod";
import { assertUniqueElicitIds } from "./elicit-support.ts";
import { toolSample } from "./sampling.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation, Outcome } from "@standard-durability/core";
import { defineEffect, type EffectDefinition } from "@sweatpan.ts/core";
import type {
  ToolBuilder,
  ToolContext,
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
 * optional result validation, and executable bodies. In Vite apps, `@sweatpan.ts/vite`
 * strips server bodies, capabilities, and sampling from client builds automatically so
 * browser UIs can import the same tool definition (relying only on `id`, `name`,
 * `description`, `context`, `elicits`, and `resultSchema`).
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

function* runToolSample(request: { prompt: string; schema?: z.ZodType }) {
  const payload = request.schema
    ? {
        prompt: request.prompt,
        schema: z.toJSONSchema(request.schema, { io: "input" }),
      }
    : { prompt: request.prompt };
  const answer = yield* toolSample.call(payload);
  if (!answer.ok) {
    throw new Error("Tool sampling failed", { cause: answer.error });
  }
  return request.schema ? request.schema.parse(answer.value) : z.string().parse(answer.value);
}

function builder<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  HasResult extends boolean = false,
  ResultIn = unknown,
  ResultOut = ResultIn,
  Sampled extends boolean = false,
>(
  id: string,
  schema: S,
  capabilities: D,
  elicits: L,
  modelName?: string,
  description?: string,
  resultSchema?: StandardSchemaV1,
  sampled = false,
): ToolBuilder<S, D, L, HasResult, ResultIn, ResultOut, Sampled> {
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
        resultSchema,
        sampled,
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
      return builder(
        id,
        schema,
        capabilities,
        merged,
        modelName,
        description,
        resultSchema,
        sampled,
      );
    },
    result(nextSchema: StandardSchemaV1) {
      if (resultSchema !== undefined) {
        throw new Error("Duplicate tool result schema");
      }
      return builder(
        id,
        schema,
        capabilities,
        elicits,
        modelName,
        description,
        nextSchema,
        sampled,
      );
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
        resultSchema,
        true,
      );
    },
    execute<R>(
      body: <Y>(
        input: StandardSchemaV1.InferOutput<S>,
        ctx: ToolContext<D, L, Y> & ToolSampler,
      ) => Operation<R, any>,
    ): ToolDefinition<S, D, L, R> {
      const effect = defineEffect({ key: id, context: schema }, function* (): Operation<
        Outcome<R, never>,
        never
      > {
        throw new Error("Tool body requires Guest acquisition");
      });
      const wrappedBody: ToolDefinition<S, D, L, R>["body"] = sampled
        ? function* (input, ctx) {
            return yield* body(input, {
              ...ctx,
              sample: runToolSample as never,
            });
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
        resultSchema: resultSchema as StandardSchemaV1<unknown, R> | undefined,
        body: wrappedBody,
      });
      authoredTools.add(tool);
      return tool;
    },
  });
  // Runtime builder enforces duplicate `.result()` / `.samples()` and composes in any order;
  // type-level conditional flags mirror those exact states without duplicating the interface.
  return api as unknown as ToolBuilder<S, D, L, HasResult, ResultIn, ResultOut, Sampled>;
}
