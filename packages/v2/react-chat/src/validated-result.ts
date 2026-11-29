import { createElement, useEffect, useState, type ComponentType } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ToolResultRenderProps } from "./contracts.ts";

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
  const raw = part.result;
  const [checked, setChecked] = useState<{
    raw: unknown;
    schema: typeof schema;
    result: { ok: true; value: R } | { ok: false };
  }>();
  useEffect(() => {
    let active = true;
    async function validate() {
      try {
        const parsed = await schema["~standard"].validate(raw);
        if (active) {
          setChecked({
            raw,
            schema,
            result: parsed.issues ? { ok: false } : { ok: true, value: parsed.value },
          });
        }
      } catch {
        if (active) {
          setChecked({ raw, schema, result: { ok: false } });
        }
      }
    }
    void validate();
    return () => {
      active = false;
    };
  }, [raw, schema]);

  if (!checked || checked.schema !== schema || !Object.is(checked.raw, raw)) {
    return null;
  }
  if (!checked.result.ok) {
    return createElement("p", { role: "alert" }, `Invalid result for ${program}`);
  }
  return createElement(component, { value: checked.result.value, part });
}
