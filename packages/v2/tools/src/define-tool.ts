import { z } from "zod";
import { assertUniqueElicitIds } from "./elicit-support.ts";
import { toolSample } from "./sampling.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Operation, Outcome } from "@standard-durability/core";
import { defineEffect, type EffectDefinition } from "@sweatpan.ts/core";
import type { ToolBuilder, ToolBuilderWithResult, ToolDefinition } from "./contracts/authoring.ts";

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

function builder<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
>(
  id: string,
  schema: S,
  capabilities: D,
  elicits: L,
  modelName?: string,
  description?: string,
  resultSchema?: StandardSchemaV1,
): ToolBuilder<S, D, L> {
  return Object.freeze({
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
      return builder(id, schema, capabilities, merged, modelName, description, resultSchema);
    },
    result<Out extends StandardSchemaV1>(
      nextSchema: Out,
    ): ToolBuilderWithResult<
      S,
      D,
      L,
      StandardSchemaV1.InferInput<Out>,
      StandardSchemaV1.InferOutput<Out>
    > {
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
      ) as unknown as ToolBuilderWithResult<
        S,
        D,
        L,
        StandardSchemaV1.InferInput<Out>,
        StandardSchemaV1.InferOutput<Out>
      >;
    },
    samples(): ReturnType<ToolBuilder<S, D, L>["samples"]> {
      if (Object.hasOwn(capabilities, "sample")) {
        throw new Error("Reserved sampling capability");
      }
      const next = builder(
        id,
        schema,
        Object.freeze({ ...capabilities, sample: toolSample }),
        elicits,
        modelName,
        description,
        resultSchema,
      );
      return {
        execute(body) {
          return next.execute(function* (input, ctx) {
            function* sample(request: { prompt: string; schema?: z.ZodType }) {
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
              return request.schema
                ? request.schema.parse(answer.value)
                : z.string().parse(answer.value);
            }
            return yield* body(input, {
              ...ctx,
              sample: sample as never,
            });
          });
        },
      };
    },
    execute<R>(body: ToolDefinition<S, D, L, R>["body"]): ToolDefinition<S, D, L, R> {
      const effect = defineEffect({ key: id, context: schema }, function* (): Operation<
        Outcome<R, never>,
        never
      > {
        throw new Error("Tool body requires Guest acquisition");
      });
      const tool = Object.freeze({
        id: effect.id,
        name: modelName,
        description,
        context: schema,
        call: effect.call,
        capabilities,
        elicits,
        resultSchema: resultSchema as StandardSchemaV1<unknown, R> | undefined,
        body,
      });
      authoredTools.add(tool);
      return tool;
    },
  });
}
