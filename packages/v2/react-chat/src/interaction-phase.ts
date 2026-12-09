import type { ToolInteractionView } from "@sweatpan.ts/chat-client";
import type { InteractionSummaryPhase } from "./contracts.ts";

/** Erased summary phase. `sending` / `unconfirmed` carry the raw submitted reply until resolved. */
export type DerivedInteractionSummary = InteractionSummaryPhase<unknown, unknown>;

/** True while the interaction is waiting for a reply and nothing is being delivered locally. */
export function isOpen(interaction: ToolInteractionView): boolean {
  return interaction.state === "waiting" && interaction.delivery === "idle";
}

/** Total projection of one interaction's facts onto a summary phase.
 * Returns undefined exactly while the interaction is open (waiting with idle delivery) — never
 * `failed`. Accepted outcomes win over local delivery; local submissions never read as replied. */
export function deriveInteractionSummary(
  interaction: ToolInteractionView,
): DerivedInteractionSummary | undefined {
  const { outcome, submitted, error, retry, check } = interaction;
  if (outcome) {
    return outcome.ok
      ? { phase: "replied", value: outcome.value }
      : { phase: "declined", reason: outcome.error };
  }
  if (interaction.state === "cancelled") {
    return { phase: "cancelled" };
  }
  if (interaction.state === "failed") {
    return { phase: "failed", error };
  }
  if (interaction.delivery !== "idle" && submitted) {
    const sending = interaction.delivery === "sending";
    if (submitted.ok) {
      return sending
        ? { phase: "sending", value: submitted.value }
        : { phase: "unconfirmed", value: submitted.value, error, retry, check };
    }
    return sending
      ? { phase: "declining", reason: submitted.error }
      : { phase: "decline-unconfirmed", reason: submitted.error, error, retry, check };
  }
  if (interaction.state === "replied") {
    // Source contract violation: replied without an outcome. Report rather than reopen controls.
    return { phase: "failed", error };
  }
  return undefined;
}
