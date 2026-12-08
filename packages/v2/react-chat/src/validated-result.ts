import { createElement, type ComponentType, type ReactNode } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ToolResultRenderProps, ToolViewFallback } from "./contracts.ts";
import { useStandardValidation } from "./standard-validation.ts";

/** Render a completed tool result only after the contract's result schema accepts it.
 * Synchronous schemas render on the first commit; async schemas render once settled.
 * Invalid results render `fallback({ kind: "invalid-result" })`, or a default alert. */
export function ValidatedResult<R>({
  part,
  schema,
  program,
  component,
  fallback,
}: {
  readonly part: ToolResultRenderProps<R>["part"];
  readonly schema: StandardSchemaV1<unknown, R>;
  readonly program: string;
  readonly component: ComponentType<ToolResultRenderProps<R>>;
  readonly fallback?: (info: ToolViewFallback) => ReactNode;
}) {
  const validation = useStandardValidation(schema, part.result);
  if (validation.status === "pending") {
    return null;
  }
  if (validation.status === "invalid") {
    return fallback
      ? fallback({ kind: "invalid-result", part })
      : createElement("p", { role: "alert" }, `Invalid result for ${program}`);
  }
  return createElement(component, { value: validation.value, part });
}
