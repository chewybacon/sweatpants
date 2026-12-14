import type { Operation } from "@standard-durability/core";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { Json } from "@sweatpan.ts/core/portable";
import type { PreparedProgram } from "@sweatpan.ts/execution";
import type { Runtime } from "@sweatpan.ts/runtime";

export type Diagnostic = {
  code: string;
  message: string;
  hint?: string;
  span?: { start: number; end: number };
};
export type ProgramResult =
  | { state: "completed"; value: Json }
  | { state: "failed"; diagnostic: Diagnostic };

export type PreparedGuest<Y> = PreparedProgram<
  ProgramResult,
  CapabilityRequest,
  Y,
  unknown,
  string
>;

export interface ProgramLanguage {
  readonly language: string;
  readonly failureConvention: string;
  fingerprint(): string;
  checkName(id: string, name: string): void;
  bind(names: readonly string[]): ProgramBindings;
  failure(error: unknown): Diagnostic | undefined;
}

export interface ProgramBindings {
  readonly identity: string;
  readonly operations: string[];
  readonly limits: Record<string, number>;
  validate<Y>(
    runtime: Runtime<Y>,
    source: string,
    input: Json,
  ): Operation<Diagnostic | undefined, Y>;
  prepare<Y>(runtime: Runtime<Y>, source: string, input: Json): Operation<PreparedGuest<Y>, Y>;
}

export const limit = { code: "limit", message: "The program exceeded a published resource limit." };
const messages: Record<string, string> = {
  "invalid-arguments": "Check the input against describe.",
  "access-denied": "This call is not available.",
  "invalid-result": "The tool returned an invalid result.",
  "call-failed": "The tool failed.",
  "invalid-cursor": "Start again without a cursor.",
};
export function refusal(code: string) {
  return { ok: false as const, error: { code, message: messages[code] ?? "Call failed." } };
}

export function callFailure(code: string) {
  return Object.hasOwn(messages, code) ? refusal(code).error : undefined;
}
