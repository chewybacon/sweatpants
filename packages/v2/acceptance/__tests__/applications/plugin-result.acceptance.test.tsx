import { act, render } from "@testing-library/react";
import { expect, it } from "vitest";
import { z } from "zod";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { defineToolContract } from "@sweatpan.ts/tools/contract";
import { definePlugin, ToolResult, ToolUIProvider, type ToolResultProps } from "@sweatpan.tsx/chat";

it("renders only the current validated result, even when an older validation settles later", async () => {
  let releaseFirstValidation!: () => void;
  const firstValidationMayFinish = new Promise<void>((resolve) => {
    releaseFirstValidation = resolve;
  });
  const contract = defineToolContract({
    id: "result/async",
    parameters: z.object({}),
    result: {
      "~standard": {
        version: 1,
        vendor: "acceptance",
        async validate(value): Promise<StandardSchemaV1.Result<{ label: string }>> {
          if (typeof value !== "string") {
            return { issues: [{ message: "Expected a string" }] };
          }
          if (value === "old") {
            await firstValidationMayFinish;
          }
          if (value === "throws") {
            throw new Error("decode failed");
          }
          return { value: { label: value.toUpperCase() } };
        },
      },
    },
  });
  const rendered: string[] = [];
  const plugin = definePlugin(contract).result(({ value }) => {
    rendered.push(value.label);
    return <output>{value.label}</output>;
  });
  function show(result: unknown) {
    const part: ToolResultProps["part"] = {
      type: "tool",
      id: "call",
      name: "result",
      program: contract.id,
      state: "completed",
      phase: "completed",
      result,
      invocation: { kind: "model", callId: "call" },
      parts: [],
    };
    return (
      <ToolUIProvider plugins={[plugin]}>
        <ToolResult part={part} />
      </ToolUIProvider>
    );
  }
  const ui = render(show("old"));
  try {
    expect(rendered).toEqual([]);
    ui.rerender(show("new"));
    expect(await ui.findByText("NEW")).toBeTruthy();
    await act(async () => {
      releaseFirstValidation();
      await firstValidationMayFinish;
    });
    expect(ui.getByText("NEW")).toBeTruthy();
    for (const invalid of [123, "throws"]) {
      ui.rerender(show(invalid));
      expect((await ui.findByRole("alert")).textContent).toBe("Invalid result for result/async");
    }
    expect(new Set(rendered)).toEqual(new Set(["NEW"]));
  } finally {
    releaseFirstValidation();
    ui.unmount();
  }
});
