import type { ComponentType } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ToolUI, ToolUIConfig } from "./contracts.ts";
import {
  TOOL_UI,
  type ErasedInteractionGenerator,
  type ErasedInteractionHandler,
  type ToolUIEffect,
  type ToolUIInternals,
} from "./types.ts";

/** Any tool definition or browser-safe tool contract accepted by `defineToolUI`. */
export interface ToolUISource<
  L extends Record<string, EffectDefinition> = Record<string, EffectDefinition>,
  R = unknown,
> {
  readonly id: string;
  readonly name?: string | undefined;
  readonly elicits: L;
  readonly resultSchema?: StandardSchemaV1<unknown, R> | undefined;
}

type ToolUIResultOf<Tool> = Tool extends {
  readonly resultSchema?: StandardSchemaV1<unknown, infer Out> | undefined;
}
  ? [Out] extends [never]
    ? Tool extends EffectDefinition<unknown, infer R, unknown, unknown, unknown>
      ? R
      : unknown
    : unknown extends Out
      ? Tool extends EffectDefinition<unknown, infer R, unknown, unknown, unknown>
        ? R
        : unknown
      : Out
  : Tool extends EffectDefinition<unknown, infer R, unknown, unknown, unknown>
    ? R
    : unknown;

const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;

function isGeneratorFunction(fn: unknown): boolean {
  return typeof fn === "function" && fn instanceof GeneratorFunction;
}

const CONFIG_KEYS = new Set(["interactions", "summary", "result", "render", "copy"]);

function assertComponent(value: unknown, label: string): asserts value is ComponentType<any> {
  // Function components, class components, and exotic components (memo/forwardRef/lazy).
  if (typeof value !== "function" && (typeof value !== "object" || value === null)) {
    throw new Error(`Invalid tool UI ${label}`);
  }
}

/** Declare the browser UI for an authored tool or contract in one module-level configuration.
 * `interactions` maps elicit aliases to single-step components (rendered directly, SSR-safe)
 * or multi-step `function*` generators (`yield* ctx.render(Component, props)`); `summary` renders
 * in-flight and settled interactions; `result` renders the completed result (validated when
 * `resultSchema` is declared); `render` frames the tool; `copy` carries display labels.
 * Use `@sweatpan.ts/vite` to strip server execution bodies from client bundles automatically. */
export function defineToolUI<Tool extends ToolUISource<Record<string, EffectDefinition>, any>>(
  tool: Tool,
  config: ToolUIConfig<Tool["elicits"], ToolUIResultOf<Tool>>,
): ToolUI {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(`Unknown tool UI option: ${key}`);
    }
  }
  const byKey = new Map<string, EffectDefinition>();
  const seenIds = new Set<string>();
  for (const [key, definition] of Object.entries(tool.elicits)) {
    if (seenIds.has(definition.id)) {
      throw new Error(`Duplicate tool UI effect identity: ${definition.id}`);
    }
    seenIds.add(definition.id);
    byKey.set(key, definition);
  }
  function definitionFor(key: string, kind: string) {
    const definition = byKey.get(key);
    if (!definition) {
      throw new Error(`Unknown tool UI ${kind}: ${key}`);
    }
    return definition;
  }

  const handlers = new Map<string, ErasedInteractionHandler>();
  for (const [key, handler] of Object.entries(config.interactions ?? {})) {
    definitionFor(key, "interaction");
    if (handler === undefined) {
      continue;
    }
    if (isGeneratorFunction(handler)) {
      handlers.set(key, {
        kind: "generator",
        generator: handler as unknown as ErasedInteractionGenerator,
      });
    } else {
      assertComponent(handler, `interaction: ${key}`);
      handlers.set(key, { kind: "component", component: handler });
    }
  }
  const summaries = new Map<string, ComponentType<any>>();
  for (const [key, summary] of Object.entries(config.summary ?? {})) {
    definitionFor(key, "summary");
    if (summary !== undefined) {
      assertComponent(summary, `summary: ${key}`);
      summaries.set(key, summary);
    }
  }
  if (config.result !== undefined) {
    assertComponent(config.result, "result");
  }
  if (config.render !== undefined) {
    assertComponent(config.render, "render");
  }

  const effects = new Map<string, ToolUIEffect>();
  for (const [key, definition] of byKey) {
    effects.set(
      definition.id,
      Object.freeze({
        key,
        definition,
        handler: handlers.get(key),
        summary: summaries.get(key),
      }),
    );
  }
  const internals: ToolUIInternals = Object.freeze({
    contract: { id: tool.id, elicits: tool.elicits },
    name: tool.name,
    copy: config.copy ? Object.freeze({ ...config.copy }) : undefined,
    effects,
    resultSchema: tool.resultSchema,
    result: config.result as ComponentType<any> | undefined,
    render: config.render as ComponentType<any> | undefined,
  });
  return Object.freeze({ program: tool.id, [TOOL_UI]: internals });
}
