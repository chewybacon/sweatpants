import { createElement, Fragment, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type {
  ChatTranscriptProps,
  ToolOutletProps,
  ToolPartTreeProps,
  ToolQuestionProps,
  ToolResultProps,
} from "./contracts.ts";
import { QuestionSlot } from "./question-slot.ts";
import { pluginForPart, useOptionalToolUI, useToolUI } from "./tool-ui-provider.ts";
import { PLUGIN_INTERNALS } from "./types.ts";

/** Render one session-bound question directly from a folded message tree without
 * subscribing to or scanning the flat presentation store. */
export function ToolQuestion({ question, placement = "inline" }: ToolQuestionProps) {
  const ui = useToolUI();
  if ((ui.placement?.(question) ?? "inline") !== placement) {
    return null;
  }
  return createElement(QuestionSlot, { key: question.id, entry: question, ui });
}

/** Render a completed tool part using the matching plugin's `.result(...)` renderer.
 * Dispatches by durable `part.program` (falling back to `part.name` only when absent). */
export function ToolResult({ part, fallback }: ToolResultProps) {
  const ui = useToolUI();
  const renderResult = pluginForPart(ui.registry, part)?.[PLUGIN_INTERNALS].renderResult;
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
  const ui = useToolUI();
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
    ...items.map((entry) => createElement(QuestionSlot, { key: entry.id, entry, ui })),
  );
}

/** Headless recursive renderer for a folded ToolPart and its ordered children.
 * Owns tree recursion, React keys, ToolQuestion dispatch, and ToolResult dispatch;
 * the caller owns visual framing and layout. `result` is `null` unless the part completed
 * and its plugin registered a `.result(...)` renderer. */
export function ToolPartTree({
  part,
  nested = false,
  renderTool,
  placement = "inline",
}: ToolPartTreeProps): ReactNode {
  const ui = useOptionalToolUI();
  const internals = ui ? pluginForPart(ui.registry, part)?.[PLUGIN_INTERNALS] : undefined;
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
  const result =
    part.state === "completed" && internals?.renderResult
      ? createElement(ToolResult, { part })
      : null;
  return renderTool({ part, nested, copy: internals?.copy, children, result });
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
