import type { Operation } from "@standard-durability/core";
import type { JournalBackend, JournalBindingOptions, JournalRecord } from "./contracts.ts";
import { createJournalRecord } from "./journal-tree.ts";

export interface RootAdmissionRequest {
  readonly mode: "create-or-resume" | "create-only" | "resume-only";
  readonly input:
    | { readonly supplied: false }
    | { readonly supplied: true; readonly value: unknown };
}
export type RootAdmissionCode =
  | "MISSING"
  | "EXISTS"
  | "INPUT_REQUIRED"
  | "PROGRAM_MISMATCH"
  | "INPUT_CONFLICT";
export type RootAdmissionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: RootAdmissionCode };

/** Decide against an actual lookup, not a synthesized empty journal. Publish the
 * new record and request activation in that same transaction only on creation. */
export function resolveRootAdmission(
  record: JournalRecord | undefined,
  program: string,
  { mode, input }: RootAdmissionRequest,
  equals: (a: unknown, b: unknown) => boolean,
): RootAdmissionResult & { readonly created?: JournalRecord } {
  if (record) {
    if (mode === "create-only") {
      return { ok: false, code: "EXISTS" };
    }
    if (record.snapshot.program !== program) {
      return { ok: false, code: "PROGRAM_MISMATCH" };
    }
    if (record.parent || !record.snapshot.admission) {
      throw new Error("Cannot resume a root invocation without root admission");
    }
    if (input.supplied && !equals(record.snapshot.admission.input, input.value)) {
      return { ok: false, code: "INPUT_CONFLICT" };
    }
    return { ok: true };
  }
  if (mode === "resume-only") {
    return { ok: false, code: "MISSING" };
  }
  if (!input.supplied) {
    return { ok: false, code: "INPUT_REQUIRED" };
  }
  const created = createJournalRecord(program);
  return { ok: true, created: { ...created, snapshot: admitUnstartedRoot(created, input.value) } };
}

/** Execute atomic root admission through any JournalBackend whose records.get reports
 * absent roots honestly (returning `undefined` rather than synthesizing an empty row). */
export function resolveRoot<Y>(
  backend: JournalBackend<Y>,
  options: Pick<JournalBindingOptions, "program" | "equals">,
  id: string,
  request: RootAdmissionRequest,
): Operation<RootAdmissionResult, Y> {
  return backend.transact(function* ({ records }) {
    const existing = yield* records.get(id);
    const decision = resolveRootAdmission(existing, options.program, request, options.equals);
    if (!decision.ok) {
      return decision;
    }
    if (decision.created) {
      yield* records.set(id, decision.created);
    }
    return { ok: true as const };
  });
}

export function admitUnstartedRoot<R, Q, S>(
  { snapshot, parent }: JournalRecord<R, Q, S>,
  input: unknown,
) {
  if (parent || snapshot.admission || snapshot.status !== "running" || snapshot.revision !== 0) {
    throw new Error("Admission requires an unstarted root journal");
  }
  return { ...snapshot, admission: { input }, revision: snapshot.revision + 1 };
}
