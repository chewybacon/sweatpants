import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { OwnedJournal } from "@sweatpan.ts/durable";
import type {
  ProgramLanguage,
  ProgramResult as Result,
} from "@sweatpan.ts/codemode-runtime/program";
import type { PortableHost, PortableServices } from "@sweatpan.ts/tools/portable";
import type { Diagnostic, Json, Mode } from "../playground.ts";
export type { ProgramResult as Result } from "@sweatpan.ts/codemode-runtime/program";

export type Environment<Y> = Pick<
  PortableServices<Y>,
  "runtime" | "storage" | "implementation" | "simulation"
> & {
  address: {
    program: string;
    forCommand(scope: string, commandId: string): string;
    valid(id: string): boolean;
  };
  functions: PortableHost<Y>;
  hash(value: unknown): string;
  same(a: unknown, b: unknown): boolean;
};
export type Permission =
  | "catalog"
  | "execute"
  | "read"
  | "source"
  | "input"
  | "interactions"
  | "respond"
  | "resume"
  | "cancel"
  | "visible"
  | "call"
  | "effect";
export type Access = {
  owner: string;
  can(permission: Permission, subject?: string): boolean;
};
export type Limits = {
  requestBytes: number;
  pageSize: number;
  batchSize: number;
  body: number;
  cleanup: number;
};

export type Options = {
  language: ProgramLanguage;
  limits?: Partial<Limits>;
  scope?: string;
  /** Attest compatible host bindings across restarts. Without a stable, nonempty
   * revision a new environment may inspect but not advance earlier runs. */
  revision?: string;
  mode?: Mode;
  access?: (request: Request) => Access | undefined;
};
export type Admission = {
  readonly routing?: "owned/1";
  scope: string;
  commandId: string;
  source: string;
  input: Json;
  revision: string;
};

export type Journal<Y> = OwnedJournal<Result, CapabilityRequest, unknown, string, unknown, Y>;
export type ErrorKind =
  | "rejected"
  | "invalid"
  | "forbidden"
  | "not-found"
  | "stale"
  | "conflict"
  | "host-error";
export class Fault extends Error {
  readonly diagnostic: Diagnostic;
  constructor(
    readonly kind: ErrorKind,
    detail: Diagnostic,
  ) {
    super(detail.message);
    this.diagnostic = detail;
  }
}
export function diagnostic(code: string, message: string, hint?: string): Diagnostic {
  return hint ? { code, message, hint } : { code, message };
}
export function invalid(
  code = "invalid-arguments",
  message = "Check the request fields and types.",
): never {
  throw new Fault("invalid", diagnostic(code, message));
}
export const incompatible = diagnostic(
  "incompatible-recovery",
  "Cannot verify this run. Restore its original deployment and records.",
);
export const hostError = diagnostic("host-error", "The host could not finish this operation.");
