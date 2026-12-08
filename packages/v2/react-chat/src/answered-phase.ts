import type { ToolPresentationQuestion } from "@sweatpan.ts/chat-client";
import type { AnsweredPhase } from "./contracts.ts";

/** Erased phase plus the derived convenience fields shared by `.answered` and `.selection`. */
export type DerivedAnsweredPhase = AnsweredPhase<unknown, unknown, unknown> & {
  /** True only while a local answer or decline is in flight. */
  readonly confirming: boolean;
  /** Accepted (R) or locally submitted (A) answer value; undefined for every other phase. */
  readonly chosen?: unknown;
};

/** Total projection of one question's source facts onto a single lifecycle phase.
 * Accepted outcomes win over local delivery; local submissions never read as accepted. */
export function deriveAnsweredPhase(question: ToolPresentationQuestion): DerivedAnsweredPhase {
  const { outcome, submitted } = question;
  if (outcome) {
    return outcome.ok
      ? { phase: "accepted", value: outcome.value, chosen: outcome.value, confirming: false }
      : { phase: "declined", error: outcome.error, confirming: false };
  }
  if (question.state === "cancelled") {
    return { phase: "cancelled", confirming: false };
  }
  if (question.state === "failed") {
    return { phase: "failed", error: question.error, confirming: false };
  }
  if (submitted) {
    const sending = question.delivery === "sending";
    if (submitted.ok) {
      return sending
        ? {
            phase: "submitting",
            value: submitted.value,
            chosen: submitted.value,
            confirming: true,
          }
        : {
            phase: "unconfirmed",
            value: submitted.value,
            chosen: submitted.value,
            error: question.error,
            confirming: false,
          };
    }
    return sending
      ? { phase: "declining", reason: submitted.error, confirming: true }
      : {
          phase: "decline-unconfirmed",
          reason: submitted.error,
          error: question.error,
          confirming: false,
        };
  }
  return { phase: "pending", confirming: false };
}
