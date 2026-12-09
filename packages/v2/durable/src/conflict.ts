/**
 * A journal observation lost a race before delivery authority was acquired.
 * Hosts may reread and reactivate; this never authorizes handler redelivery.
 * Settlement and invalid-grant failures deliberately do not use this error.
 */
export class JournalConflict extends Error {
  override readonly name = "JournalConflict";
}

/** Stored execution belongs to another pinned program identity. */
export class JournalProgramMismatch extends Error {
  override readonly name = "JournalProgramMismatch";
}

export type JournalAuthorityReason =
  | "unknown-grant"
  | "revoked-grant"
  | "conflicting-outcome"
  | "outside-subtree";

/** Typed durable authority rejection on interaction lookup or reply acceptance. */
export class JournalAuthorityError extends Error {
  override readonly name = "JournalAuthorityError";
  readonly reason: JournalAuthorityReason;

  constructor(reason: JournalAuthorityReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}
