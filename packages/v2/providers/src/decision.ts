import type {
  DecisionAnswer,
  DecisionAnswerFor,
  DecisionQuestion,
  DecisionRequest,
  DecisionResult,
  ModelResponseSource,
  ModelUsage,
} from "./contracts.ts";

const CHOICE_LABEL_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_INSTRUCTIONS_LEN = 8192;
const MAX_CHOICES = 64;
const MAX_SCORE_CRITERIA = 64;
const MAX_INPUT_BYTES = 32768;

export type DecisionErrorCode =
  | "decision_request_invalid"
  | "decision_model_unavailable"
  | "decision_provider_unavailable"
  | "decision_provider_failed"
  | "decision_response_invalid";

export interface DecisionErrorOptions {
  readonly cause?: unknown;
  /** True only when this failure is a final outcome of the request, safe to record and
   * replay. Defaults to false for uncertain delivery, cancellation and pre-dispatch errors. */
  readonly settled?: boolean;
  /** Provider/model attribution, when known. Does not establish settlement. */
  readonly source?: ModelResponseSource | null;
  /** Provider-reported accounting for the failed exchange; null means unreported, not zero. */
  readonly usage?: ModelUsage | null;
}

/**
 * Failure of a structured decision request. Only `settled: true` failures are recorded by
 * durable tool hosts. Provenance and accounting are independent of settlement: neither
 * their presence nor their absence changes whether the failure is safe to replay.
 */
export class DecisionError extends Error {
  readonly code: DecisionErrorCode;
  readonly settled: boolean;
  readonly source: ModelResponseSource | null;
  readonly usage: ModelUsage | null;

  constructor(code: DecisionErrorCode, message: string, options: DecisionErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DecisionError";
    this.code = code;
    this.settled = options.settled ?? false;
    this.source = options.source ?? null;
    this.usage = options.usage ?? null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnitProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (isRecord(value)) {
    return Object.values(value).every(isJsonValue);
  }
  return false;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Validate a structured decision request before provider dispatch. */
export function validateDecisionRequest<Q extends DecisionQuestion>(
  request: DecisionRequest<Q>,
): DecisionRequest<Q> {
  if (!isJsonValue(request.input)) {
    throw new DecisionError("decision_request_invalid", "Decision input must be JSON-compatible");
  }
  if (utf8ByteLength(JSON.stringify(request.input)) > MAX_INPUT_BYTES) {
    throw new DecisionError("decision_request_invalid", "Decision input exceeds 32 KiB");
  }
  const { question } = request;
  if (!isRecord(question)) {
    throw new DecisionError("decision_request_invalid", "Decision question must be an object");
  }
  if (
    typeof question.instructions !== "string" ||
    question.instructions.length === 0 ||
    question.instructions.length > MAX_INSTRUCTIONS_LEN
  ) {
    throw new DecisionError(
      "decision_request_invalid",
      "Decision instructions must be a non-empty string up to 8192 characters",
    );
  }
  if (question.type === "choice") {
    if (
      !Array.isArray(question.choices) ||
      question.choices.length < 2 ||
      question.choices.length > MAX_CHOICES
    ) {
      throw new DecisionError(
        "decision_request_invalid",
        "Decision choice question requires between 2 and 64 choices",
      );
    }
    const seen = new Set<string>();
    for (const choice of question.choices) {
      if (
        !isRecord(choice) ||
        typeof choice.value !== "string" ||
        !CHOICE_LABEL_RE.test(choice.value)
      ) {
        throw new DecisionError(
          "decision_request_invalid",
          `Invalid decision choice label: ${String(isRecord(choice) ? choice.value : choice)}`,
        );
      }
      if (
        typeof choice.description !== "string" ||
        choice.description.length > MAX_INSTRUCTIONS_LEN
      ) {
        throw new DecisionError(
          "decision_request_invalid",
          `Invalid decision choice description for ${choice.value}`,
        );
      }
      if (seen.has(choice.value)) {
        throw new DecisionError("decision_request_invalid", "Decision choices must be unique");
      }
      seen.add(choice.value);
    }
  } else if (question.type === "score") {
    if (
      !Array.isArray(question.criteria) ||
      question.criteria.length < 2 ||
      question.criteria.length > MAX_SCORE_CRITERIA
    ) {
      throw new DecisionError(
        "decision_request_invalid",
        "Decision score question requires between 2 and 64 ordered criteria",
      );
    }
    for (const criterion of question.criteria) {
      if (
        typeof criterion !== "string" ||
        criterion.length === 0 ||
        criterion.length > MAX_INSTRUCTIONS_LEN
      ) {
        throw new DecisionError(
          "decision_request_invalid",
          "Decision score criteria must be non-empty strings",
        );
      }
    }
  } else if (question.type === "bool") {
    if (
      !isRecord(question.criteria) ||
      typeof question.criteria.true !== "string" ||
      question.criteria.true.length > MAX_INSTRUCTIONS_LEN ||
      typeof question.criteria.false !== "string" ||
      question.criteria.false.length > MAX_INSTRUCTIONS_LEN
    ) {
      throw new DecisionError(
        "decision_request_invalid",
        "Decision bool criteria must be strings up to 8192 characters",
      );
    }
  } else {
    throw new DecisionError("decision_request_invalid", "Unknown decision question type");
  }
  return request;
}

/** Validate a structured decision result against the originating request, including
 * probability-sum and argmax invariants for choice distributions. */
export function validateDecisionResult<Q extends DecisionQuestion>(
  request: DecisionRequest<Q>,
  raw: unknown,
): DecisionResult<DecisionAnswerFor<Q>> {
  if (!isRecord(raw) || !isRecord(raw.answer) || !isRecord(raw.source)) {
    throw new DecisionError("decision_response_invalid", "Invalid decision response shape");
  }
  const source = raw.source;
  if (
    typeof source.api !== "string" ||
    typeof source.provider !== "string" ||
    typeof source.model !== "string" ||
    (source.responseModel !== null && typeof source.responseModel !== "string")
  ) {
    throw new DecisionError("decision_response_invalid", "Invalid decision source metadata");
  }

  const answer = raw.answer as Partial<DecisionAnswer>;
  if (answer.type === "refusal") {
    return raw as unknown as DecisionResult<DecisionAnswerFor<Q>>;
  }

  const { question } = request;
  if (question.type === "choice") {
    if (
      answer.type !== "choice" ||
      typeof answer.choice !== "string" ||
      !isUnitProbability(answer.confidence) ||
      !Array.isArray(answer.probabilities)
    ) {
      throw new DecisionError(
        "decision_response_invalid",
        "Expected a valid choice decision answer",
      );
    }
    const labels = new Set(question.choices.map((choice) => choice.value));
    const seen = new Set<string>();
    let sum = 0;
    let selectedProbability: number | undefined;
    for (const entry of answer.probabilities) {
      if (
        !isRecord(entry) ||
        typeof entry.value !== "string" ||
        !labels.has(entry.value) ||
        seen.has(entry.value) ||
        !isUnitProbability(entry.probability)
      ) {
        throw new DecisionError(
          "decision_response_invalid",
          "Decision probability distribution does not match the request choices",
        );
      }
      seen.add(entry.value);
      sum += entry.probability;
      if (entry.value === answer.choice) {
        selectedProbability = entry.probability;
      }
    }
    if (
      !labels.has(answer.choice) ||
      seen.size !== labels.size ||
      Math.abs(sum - 1) > 0.0001 ||
      selectedProbability === undefined ||
      answer.probabilities.some((entry) => entry.probability > selectedProbability + 0.000001)
    ) {
      throw new DecisionError(
        "decision_response_invalid",
        "Decision choice or distribution does not match the request",
      );
    }
    return raw as unknown as DecisionResult<DecisionAnswerFor<Q>>;
  }

  if (question.type === "score") {
    const maxScore = question.criteria.length - 1;
    if (
      answer.type !== "score" ||
      typeof answer.score !== "number" ||
      !Number.isFinite(answer.score) ||
      answer.score < 0 ||
      answer.score > maxScore + 0.000001 ||
      !isUnitProbability(answer.confidence)
    ) {
      throw new DecisionError(
        "decision_response_invalid",
        `Expected a valid score decision answer in [0, ${maxScore}]`,
      );
    }
    return raw as unknown as DecisionResult<DecisionAnswerFor<Q>>;
  }

  if (answer.type !== "bool" || !isUnitProbability(answer.probability)) {
    throw new DecisionError("decision_response_invalid", "Expected a valid bool decision answer");
  }
  return raw as unknown as DecisionResult<DecisionAnswerFor<Q>>;
}
