import { createElement, type ComponentType } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ToolResultRenderProps } from "./contracts.ts";
import { useStandardValidation } from "./standard-validation.ts";

/** Render a completed tool result only after the contract's result schema accepts it.
 * Synchronous schemas render on the first commit; async schemas render once settled. */
export function ValidatedResult<R>({
  part,
  schema,
  program,
  component,
}: {
  part: ToolResultRenderProps<R>["part"];
  schema: StandardSchemaV1<unknown, R>;
  program: string;
  component: ComponentType<ToolResultRenderProps<R>>;
}) {
  const validation = useStandardValidation(schema, part.result);
  if (validation.status === "pending") {
    return null;
  }
  if (validation.status === "invalid") {
    return createElement("p", { role: "alert" }, `Invalid result for ${program}`);
  }
  return createElement(component, { value: validation.value, part });
}
