import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition } from "@sweatpan.ts/core";
import { z } from "zod";
import type { McpForm } from "./types.ts";

const primitiveTypes = new Set(["string", "number", "integer", "boolean"]);

/** v2 authored schemas are Zod schemas behind the Standard Schema type. */
export function toJsonSchema(schema: StandardSchemaV1): Record<string, unknown> {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema as unknown as z.ZodType, {
    io: "input",
  }) as Record<string, unknown>;
  return json;
}

function isFormField(schema: unknown): schema is Record<string, unknown> {
  if (!schema || typeof schema !== "object") {
    return false;
  }
  const field = schema as Record<string, unknown>;
  if (typeof field.type === "string" && primitiveTypes.has(field.type)) {
    return true;
  }
  if (Array.isArray(field.enum) && field.enum.every((value) => typeof value === "string")) {
    return true;
  }
  // Multi-select: an array of string options.
  const items = field.items as Record<string, unknown> | undefined;
  return field.type === "array" && Array.isArray(items?.enum);
}

/**
 * Project an elicitation reply schema onto MCP's flat form vocabulary. Object replies with
 * primitive fields map directly; a single primitive reply travels as `{ value }`.
 * Anything else cannot be asked through MCP form elicitation.
 */
export function projectForm(id: string, effect: EffectDefinition): McpForm {
  if (!effect.response) {
    throw new Error(`MCP elicitation ${id} requires a response schema`);
  }
  const json = toJsonSchema(effect.response);
  if (json.type === "object") {
    const properties = (json.properties ?? {}) as Record<string, unknown>;
    for (const [name, field] of Object.entries(properties)) {
      if (!isFormField(field)) {
        throw new Error(`MCP elicitation ${id} field ${name} is not a primitive form field`);
      }
    }
    return {
      requestedSchema: {
        type: "object",
        properties: properties as Record<string, Record<string, unknown>>,
        required: Array.isArray(json.required) ? (json.required as string[]) : undefined,
      },
      wrapped: false,
    };
  }
  if (!isFormField(json)) {
    throw new Error(`MCP elicitation ${id} reply is not expressible as a form`);
  }
  return {
    requestedSchema: { type: "object", properties: { value: json }, required: ["value"] },
    wrapped: true,
  };
}

/** Reverse of projectForm for accepted content; authored schemas validate the result. */
export function readForm(form: McpForm, content: Record<string, unknown> | undefined): unknown {
  return form.wrapped ? content?.value : (content ?? {});
}
