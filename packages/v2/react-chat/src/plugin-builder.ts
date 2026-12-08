import { createElement, type ComponentType, type ReactNode } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition } from "@sweatpan.ts/core";
import { isEffectRejection } from "@sweatpan.ts/core/internal";
import type { ToolPresentationQuestion } from "@sweatpan.ts/chat-client";
import type { AuthoredToolContract } from "@sweatpan.ts/tools/contract";
import { deriveAnsweredPhase, type DerivedAnsweredPhase } from "./answered-phase.ts";
import type {
  AnsweredQuestionProps,
  PluginAnsweredRenderers,
  PluginElicitComponents,
  PluginElicitHandlers,
  PluginSelectionRenderers,
  SelectedQuestionProps,
  ToolPluginBuilder,
  ToolPluginCopy,
  ToolResultProps,
  ToolResultRenderProps,
} from "./contracts.ts";
import { useStandardValidation } from "./standard-validation.ts";
import { ValidatedResult } from "./validated-result.ts";
import { PLUGIN_INTERNALS, type ErasedPluginElicitHandler } from "./types.ts";

type CompletedPart = Extract<ToolResultProps["part"], { readonly state: "completed" }>;
type AnsweredRenderer = (question: ToolPresentationQuestion) => ReactNode;
type SelectablePhase = Extract<
  DerivedAnsweredPhase,
  { readonly phase: "accepted" | "submitting" | "unconfirmed" }
>;

interface PluginState {
  readonly components: ReadonlyMap<string, ComponentType<any>>;
  readonly handlers: ReadonlyMap<string, ErasedPluginElicitHandler>;
  readonly answered: ReadonlyMap<string, AnsweredRenderer>;
  readonly result: ((part: CompletedPart) => ReactNode) | undefined;
  readonly copy: ToolPluginCopy | undefined;
}

function isSelectable(phase: DerivedAnsweredPhase): phase is SelectablePhase {
  return (
    phase.phase === "accepted" || phase.phase === "submitting" || phase.phase === "unconfirmed"
  );
}

/** Selection summary for one question. Accepted values are already domain results; local
 * submissions are validated (sync-first, async-capable) and resolved before rendering. */
function SelectionView({
  question,
  phase,
  definition,
  component,
}: {
  readonly question: ToolPresentationQuestion;
  readonly phase: SelectablePhase;
  readonly definition: EffectDefinition;
  readonly component: ComponentType<any>;
}) {
  const local = phase.phase !== "accepted";
  const schema = local ? (definition.response as StandardSchemaV1<unknown> | undefined) : undefined;
  const validation = useStandardValidation(schema, phase.value);
  if (validation.status !== "valid") {
    return null;
  }
  let value = validation.value;
  if (local && definition.resolve) {
    const candidate = definition.resolve(question.input, value);
    if (isEffectRejection(candidate)) {
      return null;
    }
    value = candidate;
  }
  return createElement(component, {
    input: question.input,
    value,
    confirming: phase.confirming,
    phase: phase.phase,
    error: question.error,
  });
}

/** Pure, module-level UI plugin declaration for an authored tool.
 * Bind single-step React components with `.elicit({ ... })` (rendered directly) or multi-step
 * generators with `.onElicit({ *key(input, ctx) { ... } })`, summary views with `.selection({ ... })`
 * (or full history with `.answered({ ... })`), and typed completed results with `.result(Component)`.
 * Owns no runtime, client, or answer authority. */
export function definePlugin<
  S extends StandardSchemaV1,
  L extends Record<string, EffectDefinition>,
  R,
>(tool: AuthoredToolContract<S, L, R>): ToolPluginBuilder<L, R> {
  const definitionByKey = new Map<string, EffectDefinition>();
  const seenIds = new Set<string>();
  for (const key of Object.keys(tool.elicits)) {
    const definition = tool.elicits[key]!;
    if (seenIds.has(definition.id)) {
      throw new Error("Duplicate tool UI effect identity");
    }
    seenIds.add(definition.id);
    definitionByKey.set(key, definition);
  }

  function definitionFor(key: string, kind: string) {
    const definition = definitionByKey.get(key);
    if (!definition) {
      throw new Error(`Unknown tool UI ${kind}: ${key}`);
    }
    return definition;
  }

  function assertNewElicit(state: PluginState, effect: string, key: string) {
    if (state.components.has(effect) || state.handlers.has(effect)) {
      throw new Error(`Duplicate tool UI elicit handler: ${key}`);
    }
  }

  function withAnswered(
    state: PluginState,
    renderers: Record<string, ComponentType<any> | undefined>,
    kind: string,
    render: (definition: EffectDefinition, component: ComponentType<any>) => AnsweredRenderer,
  ): PluginState {
    const answered = new Map(state.answered);
    for (const key of Object.keys(renderers)) {
      const definition = definitionFor(key, kind);
      if (answered.has(definition.id)) {
        throw new Error(`Duplicate tool UI answered renderer: ${key}`);
      }
      const component = renderers[key];
      if (component) {
        answered.set(definition.id, render(definition, component));
      }
    }
    return { ...state, answered };
  }

  function makeBuilder(state: PluginState): ToolPluginBuilder<L, R> {
    const internals = Object.freeze({
      contract: tool,
      copy: state.copy,
      elicitComponents: state.components,
      elicitHandlers: state.handlers,
      renderAnswered(question: ToolPresentationQuestion) {
        if (question.program !== tool.id) {
          throw new Error("Tool UI program mismatch");
        }
        const render = state.answered.get(question.effect);
        return render ? render(question) : null;
      },
      renderResult: state.result,
    });
    return Object.freeze({
      program: tool.id,
      [PLUGIN_INTERNALS]: internals,
      onElicit(nextHandlers: PluginElicitHandlers<L>) {
        const handlers = new Map(state.handlers);
        for (const key of Object.keys(nextHandlers)) {
          const definition = definitionFor(key, "elicit handler");
          assertNewElicit(state, definition.id, key);
          const handler = nextHandlers[key];
          if (handler) {
            handlers.set(definition.id, handler as unknown as ErasedPluginElicitHandler);
          }
        }
        return makeBuilder({ ...state, handlers });
      },
      elicit(nextComponents: PluginElicitComponents<L>) {
        const components = new Map(state.components);
        for (const key of Object.keys(nextComponents)) {
          const definition = definitionFor(key, "elicit component");
          assertNewElicit(state, definition.id, key);
          const component = nextComponents[key];
          if (component) {
            components.set(definition.id, component as ComponentType<any>);
          }
        }
        return makeBuilder({ ...state, components });
      },
      selection(nextRenderers: PluginSelectionRenderers<L>) {
        return makeBuilder(
          withAnswered(
            state,
            nextRenderers as Record<string, ComponentType<SelectedQuestionProps<L[string]>>>,
            "selection renderer",
            (definition, component) => (question) => {
              const phase = deriveAnsweredPhase(question);
              if (!isSelectable(phase)) {
                return null;
              }
              return createElement(SelectionView, {
                key: question.id,
                question,
                phase,
                definition,
                component,
              });
            },
          ),
        );
      },
      answered(nextRenderers: PluginAnsweredRenderers<L>) {
        return makeBuilder(
          withAnswered(
            state,
            nextRenderers as Record<string, ComponentType<AnsweredQuestionProps<L[string]>>>,
            "answered renderer",
            (_definition, component) => (question) => {
              const props = {
                input: question.input,
                state: question.state,
                delivery: question.delivery,
                submitted: question.submitted,
                outcome: question.outcome,
                error: question.error,
                ...deriveAnsweredPhase(question),
              };
              return createElement(component, { ...props, key: question.id });
            },
          ),
        );
      },
      copy(nextCopy: ToolPluginCopy) {
        return makeBuilder({ ...state, copy: Object.freeze({ ...state.copy, ...nextCopy }) });
      },
      result(component: ComponentType<ToolResultRenderProps<R>>) {
        return makeBuilder({
          ...state,
          result: (part) =>
            createElement(ValidatedResult<R>, {
              key: part.id,
              part,
              schema: tool.resultSchema,
              program: tool.id,
              component,
            }),
        });
      },
    });
  }

  return makeBuilder({
    components: new Map(),
    handlers: new Map(),
    answered: new Map(),
    result: undefined,
    copy: undefined,
  });
}
