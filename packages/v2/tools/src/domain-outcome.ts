import type { Outcome } from "@standard-durability/core";

/** Decode only at a boundary that declares Outcome. Never classify arbitrary data by shape. */
export function domainOutcome(value: unknown): Outcome<unknown, unknown> {
  if (value && typeof value === "object" && "ok" in value) {
    if (value.ok === true && "value" in value) {
      return { ok: true, value: value.value };
    }
    if (value.ok === false && "error" in value) {
      return { ok: false, error: value.error };
    }
  }
  throw new Error("Invalid accepted tool Outcome");
}
