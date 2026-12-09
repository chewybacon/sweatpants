import type { InvocationResolutionCode, InvocationTarget } from "./contracts/host.ts";

export type InvocationErrorCode =
  | InvocationResolutionCode
  | "INPUT_INVALID"
  | "REPLY_INVALID"
  | "REPLY_CONFLICT"
  | "GRANT_UNKNOWN"
  | "GRANT_REVOKED"
  | "TARGET_OUTSIDE_TREE"
  | "CONCURRENT_STEP"
  | "DRIVER_CLOSED";

const messages: Record<InvocationErrorCode, string> = {
  MISSING: "No invocation exists to resume; supply input and allow creation to start one.",
  EXISTS: "This execution already exists; resume it or choose a fresh execution ID.",
  INPUT_REQUIRED:
    "Creating an invocation requires input; supply input or resume an existing execution.",
  PROGRAM_MISMATCH: "Use the tool whose program ID matches this execution.",
  INPUT_CONFLICT: "Input differs from admitted input; omit input to resume the stored invocation.",
  INPUT_INVALID: "Invocation input failed schema validation; inspect cause for issues.",
  REPLY_INVALID: "Interaction reply failed outcome validation; inspect cause for details.",
  REPLY_CONFLICT:
    "Conflicting accepted outcome; retry the identical reply or observe current state.",
  GRANT_UNKNOWN:
    "Unknown resolution authority; obtain a current interaction grant before replying.",
  GRANT_REVOKED: "Resolution authority revoked; observe the invocation's current state.",
  TARGET_OUTSIDE_TREE: "Reply target is not owned by this invocation subtree.",
  CONCURRENT_STEP:
    "Wait for the current next operation to finish before stepping this driver again.",
  DRIVER_CLOSED:
    "Use the driver inside its live owner scope, or acquire a new driver with drive().",
};

/** Transport-neutral failure class. Adapters map kinds to their own wire statuses.
 * `usage` marks local programming errors that should never become a wire response. */
export type InvocationErrorKind =
  | "not-found"
  | "conflict"
  | "stale"
  | "invalid"
  | "forbidden"
  | "usage";

const kinds: Record<InvocationErrorCode, InvocationErrorKind> = {
  MISSING: "not-found",
  EXISTS: "conflict",
  PROGRAM_MISMATCH: "conflict",
  INPUT_CONFLICT: "conflict",
  REPLY_CONFLICT: "conflict",
  INPUT_REQUIRED: "invalid",
  INPUT_INVALID: "invalid",
  REPLY_INVALID: "invalid",
  GRANT_UNKNOWN: "stale",
  // Re-read, then answer the current wait.
  GRANT_REVOKED: "stale",
  TARGET_OUTSIDE_TREE: "forbidden",
  CONCURRENT_STEP: "usage",
  DRIVER_CLOSED: "usage",
};

/** Stable local invocation failure. Execution and settlement errors pass through unchanged. */
export class InvocationError extends Error {
  readonly code: InvocationErrorCode;

  /** Derived from `code`; classify once here, map per transport. */
  readonly kind: InvocationErrorKind;

  readonly target?: InvocationTarget;

  constructor(
    code: InvocationErrorCode,
    options?: ErrorOptions & { readonly target?: InvocationTarget },
  ) {
    const target = options?.target;
    super(
      target ? `${messages[code]} (${target.program} @ ${target.execution})` : messages[code],
      options,
    );
    if (target) {
      this.target = { ...target };
    }
    this.name = "InvocationError";
    this.code = code;
    this.kind = kinds[code];
  }
}
