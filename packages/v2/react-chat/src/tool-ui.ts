import {
  createContext,
  createElement,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ComponentType, ReactNode } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { type EffectDefinition } from "@sweatpan.ts/core";
import { isEffectRejection } from "@sweatpan.ts/core/internal";
import type { ToolPresentationQuestion, ToolPresentationSource } from "@sweatpan.ts/chat-client";
import { ValidatedResult } from "./validated-result.ts";
import type { AuthoredToolContract } from "@sweatpan.ts/tools/contract";
import type {
  AnsweredPhase,
  AnsweredQuestionProps,
  ChatSessionProviderProps,
  ChatTranscriptProps,
  PluginAnsweredRenderers,
  PluginDecline,
  PluginElicitComponents,
  PluginElicitHandlers,
  PluginHandlerError,
  PluginSelectionRenderers,
  SelectedQuestionProps,
  ToolOutletProps,
  ToolPartTreeProps,
  ToolPluginBuilder,
  ToolPluginCopy,
  ToolQuestionProps,
  ToolResultProps,
  ToolResultRenderProps,
  ToolUIPlugin,
  ToolUIProviderProps,
} from "./contracts.ts";
import {
  PLUGIN_DECLINE_BRAND,
  PLUGIN_INTERNALS,
  type ErasedPluginElicitHandler,
  type PluginInstruction,
  type RespondingProps,
} from "./types.ts";

/** Return an explicit domain decline from a `definePlugin(tool).onElicit` generator handler. */
export function decline<E>(error: E): PluginDecline<E> {
  return Object.freeze({ [PLUGIN_DECLINE_BRAND]: true as const, ok: false as const, error });
}

function isPluginDecline(value: unknown): value is PluginDecline<unknown> {
  return typeof value === "object" && value !== null && PLUGIN_DECLINE_BRAND in value;
}

function liftComponentHandler(
  Component: ComponentType<Record<string, unknown> & RespondingProps>,
): ErasedPluginElicitHandler {
  return function* (input, ctx) {
    return yield* ctx.render(Component, input as Record<string, unknown>);
  };
}

function deriveAnsweredPhase(question: ToolPresentationQuestion): AnsweredPhase<
  unknown,
  unknown,
  unknown
> & {
  readonly confirming: boolean;
  readonly chosen?: unknown;
} {
  if (question.outcome) {
    if (question.outcome.ok) {
      return {
        phase: "accepted",
        value: question.outcome.value,
        chosen: question.outcome.value,
        confirming: false,
      };
    }
    return { phase: "declined", error: question.outcome.error, confirming: false };
  }
  if (question.state === "cancelled") {
    return { phase: "cancelled", confirming: false };
  }
  if (question.state === "failed") {
    return { phase: "failed", error: question.error, confirming: false };
  }
  if (question.submitted?.ok) {
    if (question.delivery === "sending") {
      return {
        phase: "submitting",
        value: question.submitted.value,
        chosen: question.submitted.value,
        confirming: true,
      };
    }
    return {
      phase: "unconfirmed",
      value: question.submitted.value,
      chosen: question.submitted.value,
      error: question.error,
      confirming: false,
    };
  }
  if (question.submitted && !question.submitted.ok) {
    return { phase: "declined", error: question.submitted.error, confirming: true };
  }
  return { phase: "failed", error: question.error, confirming: false };
}

/** Pure, module-level UI plugin declaration for an authored tool.
 * Bind single-step React components with `.elicit({ ... })` or multi-step generators with
 * `.onElicit({ *key(input, ctx) { ... } })`, summary views with `.selection({ ... })` (or full
 * history with `.answered({ ... })`), and typed completed results with `.result(Component)`.
 * Owns no runtime, client, or answer authority. */
export function definePlugin<
  S extends StandardSchemaV1,
  L extends Record<string, EffectDefinition>,
  R,
>(tool: AuthoredToolContract<S, L, R>): ToolPluginBuilder<L, R> {
  const effectByKey = new Map<string, string>();
  const definitionByKey = new Map<string, EffectDefinition>();
  const seenIds = new Set<string>();
  for (const key of Object.keys(tool.elicits)) {
    const definition = tool.elicits[key]!;
    if (seenIds.has(definition.id)) {
      throw new Error("Duplicate tool UI effect identity");
    }
    seenIds.add(definition.id);
    effectByKey.set(key, definition.id);
    definitionByKey.set(key, definition);
  }

  function makeBuilder(
    handlers: ReadonlyMap<string, ErasedPluginElicitHandler>,
    answeredRenderers: ReadonlyMap<string, (question: ToolPresentationQuestion) => ReactNode>,
    resultRenderer:
      | ((part: Extract<ToolResultProps["part"], { readonly state: "completed" }>) => ReactNode)
      | undefined,
    pluginCopy: ToolPluginCopy | undefined,
  ): ToolPluginBuilder<L, R> {
    const internals = Object.freeze({
      contract: tool,
      copy: pluginCopy,
      elicitHandlers: handlers,
      renderAnswered(question: ToolPresentationQuestion) {
        if (question.program !== tool.id) {
          throw new Error("Tool UI program mismatch");
        }
        const render = answeredRenderers.get(question.effect);
        if (!render) {
          return null;
        }
        return render(question);
      },
      renderResult: resultRenderer,
    });
    return Object.freeze({
      program: tool.id,
      [PLUGIN_INTERNALS]: internals,
      onElicit(nextHandlers: PluginElicitHandlers<L>) {
        const merged = new Map(handlers);
        for (const key of Object.keys(nextHandlers)) {
          const effectId = effectByKey.get(key);
          if (!effectId) {
            throw new Error(`Unknown tool UI elicit handler: ${key}`);
          }
          if (merged.has(effectId)) {
            throw new Error(`Duplicate tool UI elicit handler: ${key}`);
          }
          const handler = nextHandlers[key];
          if (handler) {
            merged.set(effectId, handler as unknown as ErasedPluginElicitHandler);
          }
        }
        return makeBuilder(merged, answeredRenderers, resultRenderer, pluginCopy);
      },
      elicit(nextComponents: PluginElicitComponents<L>) {
        const merged = new Map(handlers);
        for (const key of Object.keys(nextComponents)) {
          const effectId = effectByKey.get(key);
          if (!effectId) {
            throw new Error(`Unknown tool UI elicit component: ${key}`);
          }
          if (merged.has(effectId)) {
            throw new Error(`Duplicate tool UI elicit handler: ${key}`);
          }
          const component = nextComponents[key];
          if (component) {
            merged.set(
              effectId,
              liftComponentHandler(
                component as unknown as ComponentType<Record<string, unknown> & RespondingProps>,
              ),
            );
          }
        }
        return makeBuilder(merged, answeredRenderers, resultRenderer, pluginCopy);
      },
      selection(nextRenderers: PluginSelectionRenderers<L>) {
        const merged = new Map(answeredRenderers);
        for (const key of Object.keys(nextRenderers)) {
          const effectId = effectByKey.get(key);
          if (!effectId) {
            throw new Error(`Unknown tool UI selection renderer: ${key}`);
          }
          if (merged.has(effectId)) {
            throw new Error(`Duplicate tool UI answered renderer: ${key}`);
          }
          const component = nextRenderers[key];
          if (component) {
            merged.set(effectId, (question) => {
              const phase = deriveAnsweredPhase(question);
              if (
                phase.phase !== "accepted" &&
                phase.phase !== "submitting" &&
                phase.phase !== "unconfirmed"
              ) {
                return null;
              }
              const definition = definitionByKey.get(key);
              let value = phase.value;
              if (phase.phase !== "accepted" && definition) {
                if (definition.response) {
                  const validated = definition.response["~standard"].validate(value);
                  if (validated instanceof Promise || validated.issues) {
                    return null;
                  }
                  value = validated.value;
                }
                if (definition.resolve) {
                  const candidate = definition.resolve(question.input, value);
                  if (isEffectRejection(candidate)) {
                    return null;
                  }
                  value = candidate;
                }
              }
              const props = {
                input: question.input,
                value,
                confirming: phase.confirming,
                phase: phase.phase,
                error: question.error,
              } as SelectedQuestionProps<L[string]>;
              return createElement(component, { ...props, key: question.id });
            });
          }
        }
        return makeBuilder(handlers, merged, resultRenderer, pluginCopy);
      },
      answered(nextRenderers: PluginAnsweredRenderers<L>) {
        const merged = new Map(answeredRenderers);
        for (const key of Object.keys(nextRenderers)) {
          const effectId = effectByKey.get(key);
          if (!effectId) {
            throw new Error(`Unknown tool UI answered renderer: ${key}`);
          }
          if (merged.has(effectId)) {
            throw new Error(`Duplicate tool UI answered renderer: ${key}`);
          }
          const component = nextRenderers[key];
          if (component) {
            merged.set(effectId, (question) => {
              const phase = deriveAnsweredPhase(question);
              const props = {
                input: question.input,
                state: question.state,
                delivery: question.delivery,
                submitted: question.submitted,
                outcome: question.outcome,
                error: question.error,
                ...phase,
              } as AnsweredQuestionProps<L[string]>;
              return createElement(component, { ...props, key: question.id });
            });
          }
        }
        return makeBuilder(handlers, merged, resultRenderer, pluginCopy);
      },
      copy(nextCopy: ToolPluginCopy) {
        return makeBuilder(
          handlers,
          answeredRenderers,
          resultRenderer,
          Object.freeze({ ...pluginCopy, ...nextCopy }),
        );
      },
      result(component: ComponentType<ToolResultRenderProps<R>>) {
        return makeBuilder(
          handlers,
          answeredRenderers,
          (part) =>
            createElement(ValidatedResult<R>, {
              key: part.id,
              part,
              schema: tool.resultSchema,
              program: tool.id,
              component,
            }),
          pluginCopy,
        );
      },
    });
  }

  return makeBuilder(new Map(), new Map(), undefined, undefined);
}

interface ActiveSlot {
  readonly component: ComponentType<any>;
  readonly props: Record<string, unknown>;
  readonly onRespond: (value: unknown) => void;
  readonly step: number;
}

interface RunningQuestion {
  readonly id: string;
  question: ToolPresentationQuestion;
  readonly iterator: Iterator<PluginInstruction, unknown, unknown>;
  readonly cleanups: (() => void)[];
  step: number;
  slot: ActiveSlot | undefined;
  active: boolean;
}

interface RunnerSnapshot {
  readonly slots: ReadonlyMap<string, ActiveSlot>;
  readonly errors: ReadonlyMap<string, PluginHandlerError>;
}

const EMPTY_SNAPSHOT: RunnerSnapshot = Object.freeze({
  slots: new Map(),
  errors: new Map(),
});

/** Provider-scoped structured-concurrency runner for active plugin generators.
 * Owns one generator scope per open question ID. Never invoked during React render:
 * all generator creation, advancement, and cleanup occur in effects or event callbacks. */
class PluginRunner {
  private readonly running = new Map<string, RunningQuestion>();
  private readonly errors = new Map<string, PluginHandlerError>();
  private readonly listeners = new Set<() => void>();
  private snapshot: RunnerSnapshot = EMPTY_SNAPSHOT;
  private disposed = false;
  onError: ((failure: PluginHandlerError) => void) | undefined;

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish() {
    const slots = new Map<string, ActiveSlot>();
    for (const [id, entry] of this.running) {
      if (entry.active && entry.slot) {
        slots.set(id, entry.slot);
      }
    }
    this.snapshot = { slots, errors: new Map(this.errors) };
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private reportError(question: ToolPresentationQuestion, error: unknown) {
    const failure: PluginHandlerError = {
      program: question.program,
      effect: question.effect,
      questionId: question.id,
      error,
    };
    this.errors.set(question.id, failure);
    if (this.onError) {
      this.onError(failure);
    } else {
      console.error(
        `Plugin handler failed for ${question.program}/${question.effect} (${question.id}):`,
        error,
      );
    }
  }

  private stop(id: string) {
    const entry = this.running.get(id);
    if (!entry) {
      return;
    }
    entry.active = false;
    entry.slot = undefined;
    this.running.delete(id);
    while (entry.cleanups.length) {
      const cleanup = entry.cleanups.pop()!;
      try {
        cleanup();
      } catch (error) {
        console.error(`Plugin cleanup failed for ${id}:`, error);
      }
    }
  }

  private advance(entry: RunningQuestion, resumed?: { readonly value: unknown }) {
    if (!entry.active || this.disposed) {
      return;
    }
    try {
      let result = resumed ? entry.iterator.next(resumed.value) : entry.iterator.next();
      while (!result.done) {
        const instruction = result.value;
        if (instruction.kind === "ensure") {
          entry.cleanups.push(instruction.cleanup);
          result = entry.iterator.next(undefined);
          continue;
        }
        if (instruction.kind === "render") {
          const step = ++entry.step;
          let responded = false;
          entry.slot = {
            component: instruction.component,
            props: instruction.props,
            step,
            onRespond: (value: unknown) => {
              if (!entry.active || responded || entry.step !== step) {
                return;
              }
              responded = true;
              this.advance(entry, { value });
            },
          };
          this.publish();
          return;
        }
        throw new Error("Unsupported plugin instruction");
      }
      const finalValue = result.value;
      const currentQuestion = entry.question;
      this.stop(entry.id);
      this.publish();
      if (isPluginDecline(finalValue)) {
        if (currentQuestion.decline) {
          void currentQuestion.decline(finalValue.error);
        }
      } else {
        void currentQuestion.respond(finalValue);
      }
    } catch (error) {
      const failedQuestion = entry.question;
      this.stop(entry.id);
      this.reportError(failedQuestion, error);
      this.publish();
    }
  }

  syncQuestion(question: ToolPresentationQuestion, handler: ErasedPluginElicitHandler) {
    if (this.disposed) {
      return;
    }
    if (question.state !== "pending" || !question.canRespond) {
      let changed = false;
      if (this.running.has(question.id)) {
        this.stop(question.id);
        changed = true;
      }
      if (this.errors.delete(question.id)) {
        changed = true;
      }
      if (changed) {
        this.publish();
      }
      return;
    }
    if (this.errors.has(question.id)) {
      return;
    }
    const existing = this.running.get(question.id);
    if (existing) {
      existing.question = question;
      return;
    }
    const entry: RunningQuestion = {
      id: question.id,
      question,
      iterator: undefined as unknown as Iterator<PluginInstruction, unknown, unknown>,
      cleanups: [],
      step: 0,
      slot: undefined,
      active: true,
    };
    const ctx = {
      *render<Props extends RespondingProps>(
        component: ComponentType<Props>,
        props: Omit<Props, "onRespond">,
      ): Generator<PluginInstruction, Parameters<Props["onRespond"]>[0], unknown> {
        return (yield {
          kind: "render",
          component,
          props: props as Record<string, unknown>,
        }) as Parameters<Props["onRespond"]>[0];
      },
      *ensure(cleanup: () => void): Generator<PluginInstruction, void, unknown> {
        yield { kind: "ensure", cleanup };
      },
      get question() {
        return entry.question;
      },
    };
    try {
      (entry as { iterator: Iterator<PluginInstruction, unknown, unknown> }).iterator = handler(
        question.input,
        ctx,
      );
    } catch (error) {
      this.reportError(question, error);
      this.publish();
      return;
    }
    this.running.set(question.id, entry);
    this.advance(entry);
  }

  reconcile(
    questions: readonly ToolPresentationQuestion[],
    registry: ReadonlyMap<string, ToolUIPlugin>,
  ) {
    const openIds = new Set<string>();
    for (const question of questions) {
      if (question.state === "pending" && question.canRespond) {
        openIds.add(question.id);
        const plugin = registry.get(question.program);
        const handler = plugin?.[PLUGIN_INTERNALS].elicitHandlers.get(question.effect);
        if (handler) {
          this.syncQuestion(question, handler);
        }
      }
    }
    let changed = false;
    for (const id of [...this.running.keys()]) {
      if (!openIds.has(id)) {
        this.stop(id);
        changed = true;
      }
    }
    for (const id of [...this.errors.keys()]) {
      if (!openIds.has(id)) {
        this.errors.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.publish();
    }
  }

  setActive(active: boolean) {
    this.disposed = !active;
  }

  dispose() {
    this.disposed = true;
    for (const id of [...this.running.keys()]) {
      this.stop(id);
    }
    this.errors.clear();
    this.publish();
  }
}

interface ToolUIContextValue {
  readonly source?: ToolPresentationSource;
  readonly placement?: (question: ToolPresentationQuestion) => string;
  readonly registry: ReadonlyMap<string, ToolUIPlugin>;
  readonly runner: PluginRunner;
}

const UI = createContext<ToolUIContextValue | undefined>(undefined);

/** Registration, placement, and generator lifecycle host for tool UI plugins.
 * Mounting/unmounting never answers or cancels a durable tool on the server;
 * unmounting cleans up local client generator scopes only. */
export function ToolUIProvider({
  source,
  plugins,
  placement,
  onPluginError,
  children,
}: ToolUIProviderProps) {
  // Stabilize registry across inline `plugins={[a, b]}` renders as long as the plugin identities match.
  const stablePluginsRef = useRef<readonly ToolUIPlugin[]>(plugins);
  const samePlugins =
    stablePluginsRef.current.length === plugins.length &&
    stablePluginsRef.current.every((plugin, index) => plugin === plugins[index]);
  const stablePlugins = samePlugins
    ? stablePluginsRef.current
    : (stablePluginsRef.current = plugins);

  const registry = useMemo(() => {
    const map = new Map<string, ToolUIPlugin>();
    for (const plugin of stablePlugins) {
      if (map.has(plugin.program)) {
        throw new Error("Duplicate tool UI registration");
      }
      map.set(plugin.program, plugin);
    }
    return map;
  }, [stablePlugins]);

  const onErrorRef = useRef(onPluginError);
  useEffect(() => {
    onErrorRef.current = onPluginError;
  }, [onPluginError]);

  const [runner] = useState(() => {
    const instance = new PluginRunner();
    instance.onError = (failure) => {
      if (onErrorRef.current) {
        onErrorRef.current(failure);
      } else {
        console.error(
          `Plugin handler failed for ${failure.program}/${failure.effect} (${failure.questionId}):`,
          failure.error,
        );
      }
    };
    return instance;
  });

  useEffect(() => {
    runner.setActive(true);
    const sync = source
      ? () => {
          runner.reconcile(source.getSnapshot(), registry);
        }
      : undefined;
    sync?.();
    const unsubscribe = source && sync ? source.subscribe(sync) : undefined;
    return () => {
      unsubscribe?.();
      runner.dispose();
    };
  }, [source, registry, runner]);

  const value = useMemo<ToolUIContextValue>(
    () => ({ source, placement, registry, runner }),
    [source, placement, registry, runner],
  );
  return createElement(UI.Provider, { value }, children);
}

function QuestionSlot({
  entry,
  registry,
  runner,
}: {
  readonly entry: ToolPresentationQuestion;
  readonly registry: ReadonlyMap<string, ToolUIPlugin>;
  readonly runner: PluginRunner;
}) {
  const plugin = registry.get(entry.program);
  const internals = plugin?.[PLUGIN_INTERNALS];
  const handler = internals?.elicitHandlers.get(entry.effect);
  const { slots, errors } = useSyncExternalStore(
    runner.subscribe,
    runner.getSnapshot,
    runner.getSnapshot,
  );

  // Start, update, or stop the generator strictly after commit — never during render.
  useEffect(() => {
    if (handler) {
      runner.syncQuestion(entry, handler);
    }
  }, [entry, handler, runner]);

  if (!plugin || !internals) {
    return createElement(
      "p",
      { key: entry.id, role: "status" },
      `No UI registered for ${entry.program}`,
    );
  }

  const failure = errors.get(entry.id);
  if (failure) {
    const message = failure.error instanceof Error ? failure.error.message : String(failure.error);
    return createElement(
      "p",
      { key: entry.id, role: "alert" },
      `UI error in ${entry.program}/${entry.effect}: ${message}`,
    );
  }

  const activeSlot = slots.get(entry.id);
  if (entry.state === "pending" && entry.canRespond) {
    if (!handler) {
      return createElement(
        "p",
        { key: entry.id, role: "status" },
        `No UI registered for ${entry.program}/${entry.effect}`,
      );
    }
    if (!activeSlot) {
      return null;
    }
    return createElement(activeSlot.component, {
      ...activeSlot.props,
      key: `${entry.id}:${activeSlot.step}`,
      onRespond: activeSlot.onRespond,
    });
  }

  // Do not invoke answered renderers while a question is still pending & idle (for example,
  // during initial reconnect before canRespond becomes true).
  const answered =
    entry.state === "pending" && entry.delivery === "idle" ? null : internals.renderAnswered(entry);
  if (answered !== null && answered !== undefined) {
    return createElement(Fragment, { key: entry.id }, answered);
  }

  if (entry.state === "pending" && activeSlot) {
    return createElement(activeSlot.component, {
      ...activeSlot.props,
      key: `${entry.id}:${activeSlot.step}`,
      onRespond: activeSlot.onRespond,
    });
  }

  if (!handler) {
    return createElement(
      "p",
      { key: entry.id, role: "status" },
      `No UI registered for ${entry.program}/${entry.effect}`,
    );
  }

  return null;
}

/** Provide registered plugins and presentation source directly from a `useChat` session.
 * Eliminates passing `plugins` twice (once to `useChat` and again to `ToolUIProvider`). */
export function ChatSessionProvider({
  session,
  placement,
  onPluginError,
  children,
}: ChatSessionProviderProps) {
  return createElement(
    ToolUIProvider,
    { source: session.presentation, plugins: session.plugins, placement, onPluginError },
    children,
  );
}

/** Render one session-bound question directly from a folded message tree without
 * subscribing to or scanning the flat presentation store. */
export function ToolQuestion({ question, placement = "inline" }: ToolQuestionProps) {
  const ui = useContext(UI);
  if (!ui) {
    throw new Error("Missing ToolUIProvider");
  }
  if ((ui.placement?.(question) ?? "inline") !== placement) {
    return null;
  }
  return createElement(QuestionSlot, {
    key: question.id,
    entry: question,
    registry: ui.registry,
    runner: ui.runner,
  });
}

/** Render a completed tool part using the matching plugin's `.result(...)` renderer.
 * Dispatches by durable `part.program` (falling back to `part.name` only when absent). */
export function ToolResult({ part, fallback }: ToolResultProps) {
  const ui = useContext(UI);
  if (!ui) {
    throw new Error("Missing ToolUIProvider");
  }
  // When durable part.program is present, match it strictly; fall back to part.name only when absent.
  const plugin = part.program ? ui.registry.get(part.program) : ui.registry.get(part.name);
  const renderResult = plugin?.[PLUGIN_INTERNALS].renderResult;
  if (renderResult) {
    return createElement(Fragment, null, renderResult(part));
  }
  if (fallback) {
    return createElement(Fragment, null, fallback(part.result));
  }
  return null;
}

/** Render questions from a ToolPresentationSource at their selected location.
 * The message tree owns surrounding text, nested activity and results; this outlet
 * never flattens or owns that tree. */
export function ToolOutlet({ placement = "inline", execution, question }: ToolOutletProps) {
  const ui = useContext(UI);
  if (!ui) {
    throw new Error("Missing ToolUIProvider");
  }
  if (!ui.source) {
    throw new Error("ToolOutlet requires a ToolUIProvider source");
  }
  const entries = useSyncExternalStore(
    ui.source.subscribe,
    ui.source.getSnapshot,
    ui.source.getSnapshot,
  );
  const items = entries.filter(
    (entry) =>
      (ui.placement?.(entry) ?? "inline") === placement &&
      (execution === undefined || entry.execution === execution) &&
      (question === undefined || entry.id === question),
  );
  return createElement(
    Fragment,
    null,
    ...items.map((entry) =>
      createElement(QuestionSlot, {
        key: entry.id,
        entry,
        registry: ui.registry,
        runner: ui.runner,
      }),
    ),
  );
}

/** Headless recursive renderer for a folded ToolPart and its ordered children.
 * Owns tree recursion, React keys, ToolQuestion dispatch, and ToolResult dispatch;
 * the caller owns visual framing and layout. */
export function ToolPartTree({
  part,
  nested = false,
  renderTool,
  placement = "inline",
}: ToolPartTreeProps): ReactNode {
  const ui = useContext(UI);
  const plugin = ui
    ? part.program
      ? ui.registry.get(part.program)
      : ui.registry.get(part.name)
    : undefined;
  const copy = plugin?.[PLUGIN_INTERNALS].copy;
  const children = part.parts.map((child) =>
    child.type === "interaction"
      ? createElement(ToolQuestion, {
          key: child.question.id,
          question: child.question,
          placement,
        })
      : createElement(ToolPartTree, {
          key: child.id,
          part: child,
          nested: true,
          renderTool,
          placement,
        }),
  );
  const result = part.state === "completed" ? createElement(ToolResult, { part }) : null;
  return renderTool({ part, nested, copy, children, result });
}

/** Headless transcript renderer over folded Messages.
 * Owns ordered message, text, and nested tool traversal; the caller supplies design-system slots. */
export function ChatTranscript({
  messages,
  renderMessage,
  renderText,
  renderTool,
  placement = "inline",
}: ChatTranscriptProps): ReactNode {
  return createElement(
    Fragment,
    null,
    ...messages.map((message) => {
      const content =
        message.role === "user"
          ? message.parts.map((part, index) =>
              createElement(
                Fragment,
                { key: index },
                renderText({ text: part.text, role: "user" }),
              ),
            )
          : message.parts.map((part, index) =>
              part.type === "tool"
                ? createElement(ToolPartTree, {
                    key: part.id,
                    part,
                    renderTool,
                    placement,
                  })
                : createElement(
                    Fragment,
                    { key: index },
                    renderText({ text: part.text, role: "assistant" }),
                  ),
            );
      return createElement(
        Fragment,
        { key: message.id },
        renderMessage({ message, children: content }),
      );
    }),
  );
}
