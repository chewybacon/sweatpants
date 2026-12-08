import type { ComponentType } from "react";
import type { ToolPresentationQuestion } from "@sweatpan.ts/chat-client";
import type { PluginHandlerError, ToolUIPlugin } from "./contracts.ts";
import { isPluginDecline } from "./plugin-decline.ts";
import {
  PLUGIN_INTERNALS,
  type ErasedPluginElicitHandler,
  type PluginInstruction,
  type RespondingProps,
} from "./types.ts";

/** One rendered step of a running `.onElicit` generator. */
export interface ActiveSlot {
  readonly component: ComponentType<any>;
  readonly props: Record<string, unknown>;
  readonly onRespond: (value: unknown) => void;
  readonly step: number;
}

interface RunningQuestion {
  readonly id: string;
  question: ToolPresentationQuestion;
  iterator: Iterator<PluginInstruction, unknown, unknown> | undefined;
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

/** Provider-scoped structured-concurrency runner for multi-step `.onElicit` generators.
 * Owns one generator scope per open question ID. Never invoked during React render: all
 * generator creation, advancement, and cleanup occur in effects or event callbacks.
 * Single-step `.elicit` components bypass the runner and render directly.
 *
 * `stopAll` ends every running scope but never blocks later `syncQuestion` calls: under
 * StrictMode, children re-run their effects before the provider does, and must be able to
 * restart their generators after the simulated unmount. */
export class PluginRunner {
  private readonly running = new Map<string, RunningQuestion>();
  private readonly errors = new Map<string, PluginHandlerError>();
  private readonly listeners = new Set<() => void>();
  private snapshot: RunnerSnapshot = EMPTY_SNAPSHOT;

  constructor(private readonly onError: (failure: PluginHandlerError) => void) {}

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
    this.onError(failure);
  }

  /** Record a failure for one question (for example, a rejected direct-component `respond`). */
  report(question: ToolPresentationQuestion, error: unknown) {
    this.reportError(question, error);
    this.publish();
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

  /** Deliver a generator's final value through the question's session-bound commands. */
  private settle(question: ToolPresentationQuestion, finalValue: unknown) {
    const deliver = (send: () => Promise<void>) => {
      void send().catch((error: unknown) => {
        this.report(question, error);
      });
    };
    if (!isPluginDecline(finalValue)) {
      deliver(() => question.respond(finalValue));
      return;
    }
    const decline = question.decline;
    if (!decline) {
      this.reportError(
        question,
        new Error(
          `decline() is not supported by this question source (${question.program}/${question.effect})`,
        ),
      );
      return;
    }
    deliver(() => decline.call(question, finalValue.error));
  }

  private advance(entry: RunningQuestion, resumed?: { readonly value: unknown }) {
    if (!entry.active || !entry.iterator) {
      return;
    }
    const iterator = entry.iterator;
    try {
      let result = resumed ? iterator.next(resumed.value) : iterator.next();
      while (!result.done) {
        const instruction = result.value;
        if (instruction.kind === "ensure") {
          entry.cleanups.push(instruction.cleanup);
          result = iterator.next(undefined);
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
      const question = entry.question;
      this.stop(entry.id);
      this.settle(question, result.value);
      this.publish();
    } catch (error) {
      const question = entry.question;
      this.stop(entry.id);
      this.reportError(question, error);
      this.publish();
    }
  }

  /** Start, update, or stop the generator for one question. Idempotent per question ID. */
  syncQuestion(question: ToolPresentationQuestion, handler: ErasedPluginElicitHandler) {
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
      iterator: undefined,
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
      entry.iterator = handler(question.input, ctx);
    } catch (error) {
      this.reportError(question, error);
      this.publish();
      return;
    }
    this.running.set(question.id, entry);
    this.advance(entry);
  }

  /** Align running generators with a source snapshot: start open ones, stop closed ones. */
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

  /** End every running generator scope and clear errors. Later syncs may start fresh scopes. */
  stopAll() {
    for (const id of [...this.running.keys()]) {
      this.stop(id);
    }
    this.errors.clear();
    this.publish();
  }
}
