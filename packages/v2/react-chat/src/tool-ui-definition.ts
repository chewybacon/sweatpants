import type { ComponentType } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { AuthoredToolContract } from "@sweatpan.ts/tools/contract";
import type { ToolUI, ToolUIConfig } from "./contracts.ts";
import {
  TOOL_UI,
  type ErasedInteractionGenerator,
  type ErasedInteractionHandler,
  type ToolUIEffect,
  type ToolUIInternals,
} from "./types.ts";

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

/** Declare the browser UI for an authored tool contract in one module-level configuration.
 * `interactions` maps elicit aliases to single-step components (rendered directly, SSR-safe)
 * or multi-step `function*` generators (`yield* ctx.render(Component, props)`); `summary` renders
 * in-flight and settled interactions; `result` renders the validated completed result; `render`
 * frames the tool; `copy` carries display labels. Accepts browser-safe contracts only — never an
 * executable tool definition — and owns no runtime, client or reply authority. */
export function defineToolUI<
  S extends StandardSchemaV1,
  L extends Record<string, EffectDefinition>,
  R,
>(contract: AuthoredToolContract<S, L, R>, config: ToolUIConfig<L, R>): ToolUI {
  if ("body" in contract) {
    throw new Error("defineToolUI expects a browser-safe tool contract, not an executable tool");
  }
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(`Unknown tool UI option: ${key}`);
    }
  }
  const byKey = new Map<string, EffectDefinition>();
  const seenIds = new Set<string>();
  for (const [key, definition] of Object.entries(contract.elicits)) {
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
    contract,
    name: contract.name,
    copy: config.copy ? Object.freeze({ ...config.copy }) : undefined,
    effects,
    resultSchema: contract.resultSchema,
    result: config.result as ComponentType<any> | undefined,
    render: config.render as ComponentType<any> | undefined,
  });
  return Object.freeze({ program: contract.id, [TOOL_UI]: internals });
}
