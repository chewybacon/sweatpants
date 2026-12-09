import { useEffect, useMemo, useState } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";

/** Result of validating one raw value against an optional Standard Schema. */
export type StandardValidation<T> =
  | { readonly status: "pending" }
  | { readonly status: "valid"; readonly value: T }
  | { readonly status: "invalid" };

type Attempt<T> =
  | { readonly kind: "settled"; readonly result: StandardValidation<T> }
  | { readonly kind: "async"; readonly result: Promise<StandardValidation<T>> };

const PENDING: StandardValidation<never> = Object.freeze({ status: "pending" });
const INVALID: StandardValidation<never> = Object.freeze({ status: "invalid" });

function fromResult<T>(result: StandardSchemaV1.Result<T>): StandardValidation<T> {
  return result.issues ? INVALID : { status: "valid", value: result.value };
}

function startValidation<T>(
  schema: StandardSchemaV1<unknown, T> | undefined,
  raw: unknown,
): Attempt<T> {
  if (!schema) {
    return { kind: "settled", result: { status: "valid", value: raw as T } };
  }
  let validated: StandardSchemaV1.Result<T> | Promise<StandardSchemaV1.Result<T>>;
  try {
    validated = schema["~standard"].validate(raw);
  } catch {
    return { kind: "settled", result: INVALID };
  }
  if (validated instanceof Promise) {
    // Never rejects, so a discarded StrictMode attempt cannot surface an unhandled rejection.
    return { kind: "async", result: validated.then(fromResult, () => INVALID) };
  }
  return { kind: "settled", result: fromResult(validated) };
}

/** Sync-first Standard Schema validation for render paths.
 * Synchronous validators (for example Zod) resolve during render, so the first commit (and
 * server render) already shows the validated value. Only Promise-returning validators fall back
 * to an effect, reporting `pending` until the attempt for the current `(schema, raw)` settles.
 * Keep `raw` referentially stable across unchanged snapshots to avoid revalidation. */
export function useStandardValidation<T>(
  schema: StandardSchemaV1<unknown, T> | undefined,
  raw: unknown,
): StandardValidation<T> {
  const attempt = useMemo(() => startValidation(schema, raw), [schema, raw]);
  const [settled, setSettled] = useState<{
    readonly attempt: Attempt<T>;
    readonly result: StandardValidation<T>;
  }>();
  useEffect(() => {
    if (attempt.kind !== "async") {
      return;
    }
    let active = true;
    void attempt.result.then((result) => {
      if (active) {
        setSettled({ attempt, result });
      }
    });
    return () => {
      active = false;
    };
  }, [attempt]);
  if (attempt.kind === "settled") {
    return attempt.result;
  }
  return settled?.attempt === attempt ? settled.result : PENDING;
}
