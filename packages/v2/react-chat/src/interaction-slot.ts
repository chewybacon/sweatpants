import { createElement, useState, type ComponentType, type ReactNode } from "react";
import type { ToolInteractionView } from "@sweatpan.ts/chat-client";
import type { EffectDefinition } from "@sweatpan.ts/core";
import { isEffectRejection } from "@sweatpan.ts/core/internal";
import type { ToolUI, ToolUIError, ToolViewFallback } from "./contracts.ts";
import { useInteractionGenerator } from "./interaction-generator.ts";
import {
  deriveInteractionSummary,
  isOpen,
  type DerivedInteractionSummary,
} from "./interaction-phase.ts";
import { useStandardValidation } from "./standard-validation.ts";
import { TOOL_UI } from "./types.ts";

export interface InteractionSlotProps {
  readonly interaction: ToolInteractionView;
  readonly tool: ToolUI | undefined;
  readonly fallback: (info: ToolViewFallback) => ReactNode;
  readonly onError: (failure: ToolUIError) => void;
}

/** Summary for one settled or in-flight interaction. Local replies (`sending` / `unconfirmed`)
 * pass through `effect.response` and `effect.resolve` so the summary always receives `R`;
 * accepted outcomes are already server-transformed and render as-is. */
function InteractionSummaryView({
  interaction,
  summary,
  definition,
  component,
}: {
  readonly interaction: ToolInteractionView;
  readonly summary: DerivedInteractionSummary;
  readonly definition: EffectDefinition;
  readonly component: ComponentType<any>;
}) {
  const local = summary.phase === "sending" || summary.phase === "unconfirmed";
  const validation = useStandardValidation(
    local ? definition.response : undefined,
    local ? summary.value : undefined,
  );
  if (!local) {
    return createElement(component, { ...summary, input: interaction.input });
  }
  if (validation.status !== "valid") {
    return null;
  }
  let value = validation.value;
  if (definition.resolve) {
    const resolved = definition.resolve(interaction.input, value);
    if (isEffectRejection(resolved)) {
      return null;
    }
    value = resolved;
  }
  return createElement(component, { ...summary, input: interaction.input, value });
}

/** Render one interaction: its open control, its summary, or a fallback.
 * Mount with `key={interaction.id}`; the slot owns any running generator for that interaction. */
export function InteractionSlot({ interaction, tool, fallback, onError }: InteractionSlotProps) {
  const effect = tool?.[TOOL_UI].effects.get(interaction.effect);
  const handler = effect?.handler;
  const open = isOpen(interaction);
  const [failure, setFailure] = useState<{ readonly error: unknown }>();
  // Failures belong to one open period; reopening starts clean.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    setFailure(undefined);
  }
  const report = (error: unknown) => {
    setFailure({ error });
    onError({
      program: interaction.program,
      effect: interaction.effect,
      interaction: interaction.id,
      error,
    });
  };
  const step = useInteractionGenerator(
    interaction,
    handler?.kind === "generator" && !failure ? handler.generator : undefined,
    report,
  );

  if (!tool) {
    return fallback({ kind: "unregistered-tool", interaction });
  }
  if (open) {
    if (failure) {
      return fallback({ kind: "error", interaction, error: failure.error });
    }
    if (!handler) {
      return fallback({ kind: "unregistered-interaction", interaction });
    }
    if (handler.kind === "generator") {
      return step;
    }
    return createElement(handler.component, {
      ...(interaction.input as Record<string, unknown>),
      isDisabled: !interaction.canRespond,
      onRespond: (value: unknown) => {
        if (interaction.canRespond) {
          interaction.respond(value).catch(report);
        }
      },
      onDecline: (reason?: unknown) => {
        if (!interaction.canRespond) {
          return;
        }
        if (!interaction.decline) {
          report(
            new Error(
              `Decline is not supported by this source (${interaction.program}/${interaction.effect})`,
            ),
          );
          return;
        }
        interaction.decline(reason).catch(report);
      },
    });
  }
  const summary = deriveInteractionSummary(interaction);
  if (!summary) {
    return null;
  }
  if (effect?.summary) {
    return createElement(InteractionSummaryView, {
      interaction,
      summary,
      definition: effect.definition,
      component: effect.summary,
    });
  }
  return handler ? null : fallback({ kind: "unregistered-interaction", interaction });
}
