import { createElement, Fragment, useEffect, useSyncExternalStore } from "react";
import type { ToolPresentationQuestion } from "@sweatpan.ts/chat-client";
import type { ToolUIContextValue } from "./tool-ui-provider.ts";
import { PLUGIN_INTERNALS } from "./types.ts";

function status(entry: ToolPresentationQuestion, label: string) {
  return createElement("p", { key: entry.id, role: "status" }, `No UI registered for ${label}`);
}

/** Render one question: its open control, its answered/selection history, or a fallback.
 * Single-step `.elicit` components render directly from the question (no effect tick);
 * multi-step `.onElicit` generators run in the provider's runner after commit. */
export function QuestionSlot({
  entry,
  ui,
}: {
  readonly entry: ToolPresentationQuestion;
  readonly ui: ToolUIContextValue;
}) {
  const { registry, runner } = ui;
  const internals = registry.get(entry.program)?.[PLUGIN_INTERNALS];
  const component = internals?.elicitComponents.get(entry.effect);
  const handler = internals?.elicitHandlers.get(entry.effect);
  const { slots, errors } = useSyncExternalStore(
    runner.subscribe,
    runner.getSnapshot,
    runner.getSnapshot,
  );

  // Start, update, or stop the generator strictly after commit — never during render.
  // Re-runs after a provider `stopAll` (StrictMode remount, registry change) restart it.
  useEffect(() => {
    if (handler) {
      runner.syncQuestion(entry, handler);
    }
  }, [entry, handler, runner, registry]);

  if (!internals) {
    return status(entry, entry.program);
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
  const renderActive = () =>
    activeSlot
      ? createElement(activeSlot.component, {
          ...activeSlot.props,
          key: `${entry.id}:${activeSlot.step}`,
          onRespond: activeSlot.onRespond,
        })
      : null;

  if (entry.state === "pending" && entry.canRespond) {
    if (component) {
      return createElement(component, {
        ...(entry.input as Record<string, unknown>),
        key: entry.id,
        onRespond: (value: unknown) => {
          void entry.respond(value).catch((error: unknown) => {
            runner.report(entry, error);
          });
        },
      });
    }
    if (!handler) {
      return status(entry, `${entry.program}/${entry.effect}`);
    }
    return renderActive();
  }

  // Do not invoke answered renderers while a question is still pending & idle (for example,
  // during initial reconnect before canRespond becomes true).
  const answered =
    entry.state === "pending" && entry.delivery === "idle" ? null : internals.renderAnswered(entry);
  if (answered !== null && answered !== undefined) {
    return createElement(Fragment, { key: entry.id }, answered);
  }

  if (entry.state === "pending" && activeSlot) {
    return renderActive();
  }

  if (!handler && !component) {
    return status(entry, `${entry.program}/${entry.effect}`);
  }

  return null;
}
