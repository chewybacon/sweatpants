import type { ToolInteractionRecord } from "@sweatpan.ts/tools";
import type { StandaloneAnswer, StandaloneView, StandaloneWait } from "./contracts.ts";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid tool HTTP object");
  }
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new Error("Invalid tool HTTP identity");
  }
  return value;
}
function grant(value: unknown) {
  const data = object(value);
  return { requestId: string(data.requestId), resolutionId: string(data.resolutionId) };
}
function target(value: unknown) {
  const data = object(value);
  return { execution: string(data.execution), program: string(data.program) };
}
/** Decode the transport envelope only. Original effect schemas validate domain answers. */
export function parseStandaloneAnswer(value: unknown): StandaloneAnswer {
  const data = object(value);
  const answer = { grant: grant(data.grant), outcome: answerOutcome(data.outcome) };
  return data.target === undefined ? answer : { ...answer, target: target(data.target) };
}
function answerOutcome(value: unknown): StandaloneAnswer["outcome"] {
  const data = object(value);
  if (data.ok === true && Object.hasOwn(data, "value")) {
    return { ok: true, value: data.value };
  }
  if (data.ok === false && Object.hasOwn(data, "error")) {
    return { ok: false, error: data.error };
  }
  throw new Error("Invalid tool HTTP outcome");
}
/** Decode detached JSON state; result payloads remain unknown until the consumer's contract. */
export function parseStandaloneView(value: unknown): StandaloneView {
  const data = object(value);
  if (data.version !== "tool-http/2") {
    throw new Error("Unsupported tool HTTP version");
  }
  const base = {
    version: "tool-http/2" as const,
    execution: string(data.execution),
    program: string(data.program),
    questions: questions(data.questions),
  };
  switch (data.status) {
    case "running":
      return { ...base, status: "running" };
    case "waiting": {
      if (!Array.isArray(data.waiting) || !data.waiting.length) {
        throw new Error("Missing tool waits");
      }
      return { ...base, status: "waiting", waiting: data.waiting.map(wait) };
    }
    case "completed": {
      if (!Object.hasOwn(data, "value")) {
        throw new Error("Missing tool result");
      }
      return { ...base, status: "completed", value: data.value };
    }
    case "cancelled": {
      if (typeof data.reason !== "string") {
        throw new Error("Invalid cancellation reason");
      }
      return { ...base, status: "cancelled", reason: data.reason };
    }
    default:
      throw new Error("Invalid tool HTTP state");
  }
}

function wait(value: unknown): StandaloneWait {
  const data = object(value);
  if (!Object.hasOwn(data, "input")) {
    throw new Error("Missing tool question input");
  }
  return {
    target: target(data.target),
    effect: string(data.effect),
    input: data.input,
    grant: grant(data.grant),
  };
}

function questions(value: unknown): readonly ToolInteractionRecord[] {
  if (!Array.isArray(value)) {
    throw new Error("Missing tool question history");
  }
  let previous = -1;
  return value.map((item) => {
    const data = object(item);
    if (
      typeof data.sequence !== "number" ||
      !Number.isSafeInteger(data.sequence) ||
      data.sequence <= previous ||
      !Object.hasOwn(data, "input")
    ) {
      throw new Error("Invalid tool question history");
    }
    previous = data.sequence;
    const base = { sequence: data.sequence, effect: string(data.effect), input: data.input };
    if (data.state === "waiting" || data.state === "cancelled" || data.state === "blocked") {
      return { ...base, state: data.state };
    }
    if (data.state === "failed") {
      return { ...base, state: "failed", error: string(data.error) };
    }
    if (data.state === "replied") {
      const outcome = object(data.outcome);
      if (outcome.ok === true && Object.hasOwn(outcome, "value")) {
        return { ...base, state: "replied", outcome: { ok: true, value: outcome.value } };
      }
      if (outcome.ok === false && Object.hasOwn(outcome, "error")) {
        return { ...base, state: "replied", outcome: { ok: false, error: outcome.error } };
      }
    }
    throw new Error("Invalid tool question state");
  });
}
