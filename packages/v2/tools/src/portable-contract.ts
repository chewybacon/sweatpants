import { z } from "zod";
import { portable, sameJson, type Json } from "@sweatpan.ts/core/portable";
import type { InvocationProgram } from "./contracts/host.ts";

export type Shape =
  | { const: string | number | boolean }
  | { type: "null" | "string" | "number" | "boolean" }
  | { type: "array"; items: Shape }
  | {
      type: "object";
      properties: Record<string, Shape>;
      required: string[];
      additionalProperties: false;
    }
  | { anyOf: Shape[] };

type Projection = { result: Shape } | { error: string };
export type Contracts = {
  version: 1;
  revision: string;
  tools: Record<string, Projection>;
};

/** Only the contract content enters the digest. JSON field order is immaterial. */
export function contractText(id: string, entry: unknown): string {
  return JSON.stringify([id, entry], (_, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, (value as Record<string, unknown>)[key]]),
      );
    }
    return value;
  });
}

export type Expectation = { version: number; revision: string; digest: string };
const pairs = new WeakMap<InvocationProgram, { expected: Expectation; read: () => Contracts }>();

/** Server builds attach evidence to the original declaration, never to an ID globally. */
export function pairDefinition<T extends InvocationProgram>(
  tool: T,
  expected: Expectation,
  read: () => Contracts,
): T {
  pairs.set(tool, { expected, read });
  return tool;
}

export function verifiedContract(
  tool: InvocationProgram,
  digest: (value: string) => string,
  development?: Contracts,
  supplied?: Contracts,
) {
  const pair = pairs.get(tool);
  const expected =
    pair?.expected ??
    (development && {
      version: development.version,
      revision: development.revision,
      digest: digest(contractText(tool.id, development.tools[tool.id])),
    });
  let artifact: Contracts | undefined;
  try {
    artifact = supplied ?? (pair ? pair.read() : development);
  } catch {
    throw new Error(tool.id + ": missing or unreadable portable contract");
  }
  if (
    !expected ||
    !artifact ||
    expected.version !== 1 ||
    artifact.version !== expected.version ||
    artifact.revision !== expected.revision ||
    !artifact.tools ||
    !Object.hasOwn(artifact.tools, tool.id) ||
    digest(contractText(tool.id, artifact.tools[tool.id])) !== expected.digest
  ) {
    throw new Error(tool.id + ": missing or stale portable contract");
  }
  return { revision: expected.revision, ...contract(tool, artifact) };
}

function matches(shape: Shape, value: Json): boolean {
  if ("anyOf" in shape) {
    return shape.anyOf.some((option) => matches(option, value));
  }
  if ("const" in shape) {
    return value === shape.const;
  }
  switch (shape.type) {
    case "array":
      return Array.isArray(value) && value.every((item) => matches(shape.items, item));
    case "object":
      return (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        shape.required.every((key) => Object.hasOwn(value, key)) &&
        Object.entries(value).every(
          ([key, item]) =>
            Object.hasOwn(shape.properties, key) && matches(shape.properties[key]!, item),
        )
      );
    case "null":
      return value === null;
    default:
      return typeof value === shape.type;
  }
}

export function schema(value: unknown, id: string) {
  if (!(value instanceof z.ZodType)) {
    throw new Error(id + ": missing portable schema");
  }
  try {
    const { $schema: _, ...shape } = z.toJSONSchema(value, {
      io: "input",
      target: "draft-7",
      metadata: z.registry(),
    });
    return shape;
  } catch {
    throw new Error(id + ": unsupported portable schema");
  }
}

function compatible(shape: Shape, declared: z.core.JSONSchema.JSONSchema, field: string): void {
  if ("anyOf" in shape) {
    for (const variant of shape.anyOf) {
      compatible(variant, declared, field);
    }
    return;
  }
  if (declared.anyOf) {
    for (const option of declared.anyOf) {
      try {
        compatible(shape, option, field);
        return;
      } catch {
        continue;
      }
    }
    throw new Error(field + ": incompatible union");
  }
  const type = "const" in shape ? typeof shape.const : shape.type;
  if (type !== declared.type && !(type === "number" && declared.type === "integer")) {
    throw new Error(field + ": incompatible output");
  }
  if ("const" in shape) {
    if ("const" in declared && declared.const !== shape.const) {
      throw new Error(field + ": incompatible literal");
    }
  } else if (shape.type === "object") {
    for (const [key, member] of Object.entries(shape.properties)) {
      const property = declared.properties?.[key];
      if (!property || typeof property !== "object") {
        throw new Error(field + "." + key + ": missing field");
      }
      compatible(member, property, field + "." + key);
    }
    for (const key of declared.required ?? []) {
      if (!shape.required.includes(key)) {
        throw new Error(field + "." + key + ": incompatible required field");
      }
    }
  } else if (
    shape.type === "array" &&
    declared.items &&
    !Array.isArray(declared.items) &&
    typeof declared.items === "object"
  ) {
    compatible(shape.items, declared.items, field + "[]");
  }
}

function contract(tool: InvocationProgram, build: Contracts) {
  const artifact = build.tools[tool.id];
  if (!Object.hasOwn(build.tools, tool.id) || !artifact) {
    throw new Error(tool.id + ": missing contract");
  }
  const shape = "result" in artifact ? artifact.result : undefined;
  const declared = tool.output && schema(tool.output, tool.id);
  if (
    "error" in artifact &&
    (!declared ||
      !Object.keys(declared).length ||
      artifact.error === "ambiguous definition" ||
      artifact.error === "unrecognized tool result declaration")
  ) {
    throw new Error(tool.id + ": " + artifact.error);
  }
  if (shape && declared) {
    compatible(shape, declared, tool.id);
  }
  return {
    result: declared ?? shape!,
    accepts(value: unknown): value is Json {
      if (!portable(value) || (shape && !matches(shape, value))) {
        return false;
      }
      if (tool.output) {
        const parsed = tool.output["~standard"].validate(structuredClone(value));
        if (
          parsed instanceof Promise ||
          parsed.issues ||
          !portable(parsed.value) ||
          !sameJson(value, parsed.value)
        ) {
          return false;
        }
      }
      return true;
    },
  };
}
