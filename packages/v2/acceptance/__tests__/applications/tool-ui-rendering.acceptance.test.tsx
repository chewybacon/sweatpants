import { StrictMode, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fireEvent, render } from "@testing-library/react";
import { expect, it } from "vitest";
import { z } from "zod";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { defineEffect } from "@sweatpan.ts/core";
import { defineToolContract } from "@sweatpan.ts/tools/contract";
import type { ToolPresentationQuestion } from "@sweatpan.ts/chat-client";
import {
  decline,
  definePlugin,
  ToolPartTree,
  ToolQuestion,
  ToolResult,
  ToolUIProvider,
  type PluginHandlerError,
  type ToolPart,
  type ToolPartTreeProps,
  type ToolResultProps,
} from "@sweatpan.tsx/chat";

const pickColor = defineEffect({
  key: "acceptance/tool-ui/pick-color/1",
  context: z.object({ prompt: z.string() }),
  response: z.object({ color: z.enum(["red", "blue"]) }),
});
const planTrip = defineEffect({
  key: "acceptance/tool-ui/plan-trip/1",
  context: z.object({ from: z.string() }),
  response: z.object({ to: z.string(), nights: z.number() }),
});
const contract = defineToolContract({
  id: "acceptance/tool-ui/1",
  name: "tool_ui",
  parameters: z.object({}),
  elicits: { pickColor, planTrip },
  result: z.object({ label: z.string() }).transform((value) => value.label.toUpperCase()),
});

function ColorPicker({
  prompt,
  onRespond,
}: {
  readonly prompt: string;
  readonly onRespond: (value: { color: "red" | "blue" }) => void;
}) {
  return <button onClick={() => onRespond({ color: "red" })}>{prompt}</button>;
}

function Step({
  label,
  onRespond,
}: {
  readonly label: string;
  readonly onRespond: (value: string) => void;
}) {
  return <button onClick={() => onRespond(label)}>{label}</button>;
}

const plugin = definePlugin(contract)
  .elicit({ pickColor: ColorPicker })
  .onElicit({
    *planTrip(input, ctx) {
      const to = yield* ctx.render(Step, { label: `Leave ${input.from}` });
      const nights = yield* ctx.render(Step, { label: `Stay after ${to}` });
      if (nights === "never") {
        return decline({ reason: "no stay" });
      }
      return { to, nights: 2 };
    },
  })
  .result(({ value }) => <output>{value}</output>);

function question(
  effect: string,
  input: unknown,
  respond: ToolPresentationQuestion["respond"],
): ToolPresentationQuestion {
  return {
    id: `question:${effect}`,
    execution: "execution",
    program: contract.id,
    effect,
    input,
    state: "pending",
    delivery: "idle",
    canRespond: true,
    respond,
  };
}

function completed(result: unknown, program = contract.id): ToolResultProps["part"] {
  return {
    type: "tool",
    id: `call:${program}`,
    name: "tool_ui",
    program,
    invocation: { kind: "model", callId: `call:${program}` },
    parts: [],
    phase: "completed",
    state: "completed",
    result,
  };
}

it("renders source-less ToolQuestions after a StrictMode remount, with .elicit components drawn directly", async () => {
  const responses: unknown[] = [];
  const respond = async (value: unknown) => {
    responses.push(value);
  };
  const color = question(pickColor.id, { prompt: "Pick red" }, respond);
  const trip = question(planTrip.id, { from: "Oslo" }, respond);
  const tree = (
    <ToolUIProvider plugins={[plugin]}>
      <ToolQuestion question={color} />
      <ToolQuestion question={trip} />
    </ToolUIProvider>
  );
  // Single-step components need no effect: they appear in a server render.
  expect(renderToStaticMarkup(tree)).toContain("Pick red");

  const ui = render(<StrictMode>{tree}</StrictMode>);
  try {
    // Both survive StrictMode's simulated unmount/remount (child effects run before the provider's).
    expect(ui.getByRole("button", { name: "Pick red" })).toBeTruthy();
    expect(ui.getByRole("button", { name: "Leave Oslo" })).toBeTruthy();
    fireEvent.click(ui.getByRole("button", { name: "Leave Oslo" }));
    fireEvent.click(await ui.findByRole("button", { name: "Stay after Leave Oslo" }));
    fireEvent.click(ui.getByRole("button", { name: "Pick red" }));
    expect(responses).toEqual([{ to: "Leave Oslo", nights: 2 }, { color: "red" }]);
  } finally {
    ui.unmount();
  }
});

it("reports decline() on a source without decline through onPluginError instead of blanking", async () => {
  const failures: PluginHandlerError[] = [];
  const responses: unknown[] = [];
  const declining = definePlugin(contract).onElicit({
    *planTrip(_input, ctx) {
      yield* ctx.render(Step, { label: "Decline trip" });
      return decline({ reason: "no stay" });
    },
  });
  const trip = question(planTrip.id, { from: "Oslo" }, async (value) => {
    responses.push(value);
  });
  const ui = render(
    <StrictMode>
      <ToolUIProvider plugins={[declining]} onPluginError={(failure) => failures.push(failure)}>
        <ToolQuestion question={trip} />
      </ToolUIProvider>
    </StrictMode>,
  );
  try {
    fireEvent.click(ui.getByRole("button", { name: "Decline trip" }));
    const alert = await ui.findByRole("alert");
    expect(alert.textContent).toContain("decline() is not supported");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ program: contract.id, questionId: trip.id });
    expect(responses).toEqual([]);
  } finally {
    ui.unmount();
  }
});

it("renders synchronous results on the first render and passes null result slots without a renderer", async () => {
  const withResult = (
    <ToolUIProvider plugins={[plugin]}>
      <ToolResult part={completed({ label: "sync" })} />
    </ToolUIProvider>
  );
  // A synchronous schema validates during render: no effect tick and no blank first commit.
  expect(renderToStaticMarkup(withResult)).toBe("<output>SYNC</output>");
  const ui = render(withResult);
  expect(ui.getByText("SYNC")).toBeTruthy();
  ui.unmount();

  // Async schemas still resolve once their validation settles.
  const asyncContract = defineToolContract({
    id: "acceptance/tool-ui/async/1",
    parameters: z.object({}),
    result: {
      "~standard": {
        version: 1,
        vendor: "acceptance",
        async validate(value): Promise<StandardSchemaV1.Result<string>> {
          return { value: `async ${String((value as { label: string }).label)}` };
        },
      },
    },
  });
  const asyncPlugin = definePlugin(asyncContract).result(({ value }) => <output>{value}</output>);
  const asyncTree = (
    <ToolUIProvider plugins={[asyncPlugin]}>
      <ToolResult part={completed({ label: "later" }, asyncContract.id)} />
    </ToolUIProvider>
  );
  expect(renderToStaticMarkup(asyncTree)).toBe("");
  const asyncUi = render(asyncTree);
  expect(await asyncUi.findByText("async later")).toBeTruthy();
  asyncUi.unmount();

  // ToolPartTree only offers a result slot when a `.result(...)` renderer exists.
  const slots: { program?: string; result: ReactNode }[] = [];
  const renderTool: ToolPartTreeProps["renderTool"] = ({ part, result }) => {
    slots.push({ program: part.program, result });
    return <article>{result}</article>;
  };
  const noResult = definePlugin(asyncContract);
  const parts: ToolPart[] = [
    completed({ label: "kept" }),
    completed({ label: "none" }, asyncContract.id),
    completed({ label: "unregistered" }, "acceptance/tool-ui/unregistered/1"),
  ];
  const tree = render(
    <ToolUIProvider plugins={[plugin, noResult]}>
      {parts.map((part) => (
        <ToolPartTree key={part.id} part={part} renderTool={renderTool} />
      ))}
    </ToolUIProvider>,
  );
  try {
    expect(tree.getByText("KEPT")).toBeTruthy();
    const byProgram = new Map(slots.map((slot) => [slot.program, slot.result]));
    expect(byProgram.get(contract.id)).not.toBeNull();
    expect(byProgram.get(asyncContract.id)).toBeNull();
    expect(byProgram.get("acceptance/tool-ui/unregistered/1")).toBeNull();
  } finally {
    tree.unmount();
  }
});

it("renders .selection summaries for in-flight answers whose response schema validates asynchronously", async () => {
  const asyncResponse: StandardSchemaV1<unknown, string> = {
    "~standard": {
      version: 1,
      vendor: "acceptance",
      async validate(value): Promise<StandardSchemaV1.Result<string>> {
        return { value: `validated ${String(value)}` };
      },
    },
  };
  const asyncChoice = defineEffect({
    key: "acceptance/tool-ui/async-choice/1",
    context: z.object({ prompt: z.string() }),
    response: asyncResponse,
  });
  const choiceContract = defineToolContract({
    id: "acceptance/tool-ui/async-choice-tool/1",
    parameters: z.object({}),
    elicits: { choose: asyncChoice },
    result: z.unknown(),
  });
  const selectionPlugin = definePlugin(choiceContract).selection({
    choose: ({ value, phase, confirming }) => (
      <p>
        {phase}: {value} {confirming ? "(confirming)" : ""}
      </p>
    ),
  });
  const submitting = {
    ...question(asyncChoice.id, { prompt: "Choose" }, async () => {}),
    program: choiceContract.id,
    delivery: "sending" as const,
    canRespond: false,
    submitted: { ok: true as const, value: "blue" },
  };
  const ui = render(
    <ToolUIProvider plugins={[selectionPlugin]}>
      <ToolQuestion question={submitting} />
    </ToolUIProvider>,
  );
  try {
    expect((await ui.findByText(/^submitting:/)).textContent).toBe(
      "submitting: validated blue (confirming)",
    );
  } finally {
    ui.unmount();
  }
});
