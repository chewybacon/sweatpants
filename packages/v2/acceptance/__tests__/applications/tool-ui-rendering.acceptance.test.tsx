import { StrictMode, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, fireEvent, render } from "@testing-library/react";
import { expect, it } from "vitest";
import { z } from "zod";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { defineEffect } from "@sweatpan.ts/core";
import { defineToolContract } from "@sweatpan.ts/tools/contract";
import {
  defineToolUI,
  ToolView,
  type InteractionComponentProps,
  type ToolInteractionView,
  type ToolPart,
  type ToolUIError,
  type ToolUIRenderProps,
  type ToolViewFallback,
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
  isDisabled,
  onRespond,
  onDecline,
}: InteractionComponentProps<typeof pickColor>) {
  return (
    <>
      <button disabled={isDisabled} onClick={() => onRespond({ color: "red" })}>
        {prompt}
      </button>
      {onDecline && (
        <button disabled={isDisabled} onClick={() => onDecline({ reason: "no color" })}>
          No color
        </button>
      )}
    </>
  );
}

function Step({
  label,
  isDisabled,
  onRespond,
}: {
  readonly label: string;
  readonly isDisabled?: boolean;
  readonly onRespond: (value: string) => void;
}) {
  return (
    <button disabled={isDisabled} onClick={() => onRespond(label)}>
      {label}
    </button>
  );
}

/** Counts generator runs against `ctx.ensure` cleanups so lifetimes stay observable. */
function createLifetimes() {
  return { starts: 0, cleanups: 0 };
}

function defineTripUI(lifetimes = createLifetimes()) {
  return defineToolUI(contract, {
    copy: { label: "Trip", working: "Planning a trip…" },
    interactions: {
      pickColor: ColorPicker,
      *planTrip(input, ctx) {
        lifetimes.starts++;
        yield* ctx.ensure(() => {
          lifetimes.cleanups++;
        });
        const to = yield* ctx.render(Step, { label: `Leave ${input.from}` });
        const nights = yield* ctx.render(Step, { label: `Stay after ${to}` });
        if (nights === "never") {
          return ctx.decline({ reason: "no stay" });
        }
        return { to, nights: 2 };
      },
    },
    summary: {
      planTrip: (props) => <p>Trip {props.phase}</p>,
    },
    result: ({ value }) => <output>{value}</output>,
  });
}

const tripUI = defineTripUI();

function interaction(
  effect: string,
  input: unknown,
  overrides: Partial<ToolInteractionView> = {},
): ToolInteractionView {
  return {
    id: `interaction:${effect}`,
    execution: "execution",
    program: contract.id,
    effect,
    input,
    state: "waiting",
    delivery: "idle",
    canRespond: true,
    respond: async () => {},
    ...overrides,
  };
}

function running(interactions: readonly ToolInteractionView[]): ToolPart {
  return {
    type: "tool",
    id: "call:running",
    name: "tool_ui",
    program: contract.id,
    invocation: { kind: "model", callId: "call:running" },
    parts: interactions.map((child) => ({ type: "interaction", interaction: child })),
    phase: "awaiting-input",
    state: "running",
  };
}

function completed(result: unknown, program = contract.id): ToolPart {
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

it("renders single-step components directly and runs generators after a StrictMode remount", async () => {
  const responses: unknown[] = [];
  const respond = async (value: unknown) => {
    responses.push(value);
  };
  const part = running([
    interaction(pickColor.id, { prompt: "Pick red" }, { respond }),
    interaction(planTrip.id, { from: "Oslo" }, { respond }),
  ]);
  const tree = <ToolView part={part} tools={[tripUI]} />;
  // Single-step components need no effect: they appear in a server render.
  expect(renderToStaticMarkup(tree)).toContain("Pick red");

  const ui = render(<StrictMode>{tree}</StrictMode>);
  try {
    expect(ui.getByRole("button", { name: "Pick red" })).toBeTruthy();
    fireEvent.click(await ui.findByRole("button", { name: "Leave Oslo" }));
    fireEvent.click(await ui.findByRole("button", { name: "Stay after Leave Oslo" }));
    fireEvent.click(ui.getByRole("button", { name: "Pick red" }));
    expect(responses).toEqual([{ to: "Leave Oslo", nights: 2 }, { color: "red" }]);
  } finally {
    ui.unmount();
  }
});

it("keeps open controls and generator steps mounted while canRespond dips", async () => {
  const lifetimes = createLifetimes();
  const ui$ = defineTripUI(lifetimes);
  const responses: unknown[] = [];
  const respond = async (value: unknown) => {
    responses.push(value);
  };
  const tree = (canRespond: boolean) => (
    <StrictMode>
      <ToolView
        part={running([
          interaction(pickColor.id, { prompt: "Pick red" }, { respond, canRespond }),
          interaction(planTrip.id, { from: "Oslo" }, { respond, canRespond }),
        ])}
        tools={[ui$]}
      />
    </StrictMode>
  );
  const ui = render(tree(true));
  try {
    fireEvent.click(await ui.findByRole("button", { name: "Leave Oslo" }));
    await ui.findByRole("button", { name: "Stay after Leave Oslo" });
    const active = lifetimes.starts - lifetimes.cleanups;
    expect(active).toBe(1);

    // An unrelated exchange or concurrent interaction makes the session briefly unable to reply.
    ui.rerender(tree(false));
    const color = ui.getByRole("button", { name: "Pick red" });
    expect(color.hasAttribute("disabled")).toBe(true);
    // The wizard stays at step 2 with reactive isDisabled: never blanked, never reset, never cleaned up.
    const stay = ui.getByRole("button", { name: "Stay after Leave Oslo" });
    expect(stay.hasAttribute("disabled")).toBe(true);
    expect(ui.queryByRole("button", { name: "Leave Oslo" })).toBeNull();
    expect(lifetimes.starts - lifetimes.cleanups).toBe(1);
    fireEvent.click(stay);
    fireEvent.click(color);
    expect(responses).toEqual([]);

    ui.rerender(tree(true));
    expect(ui.getByRole("button", { name: "Pick red" }).hasAttribute("disabled")).toBe(false);
    expect(ui.getByRole("button", { name: "Stay after Leave Oslo" }).hasAttribute("disabled")).toBe(
      false,
    );
    fireEvent.click(ui.getByRole("button", { name: "Stay after Leave Oslo" }));
    await act(async () => {});
    expect(responses).toEqual([{ to: "Leave Oslo", nights: 2 }]);
  } finally {
    ui.unmount();
  }
});

it("runs ctx.ensure cleanups as soon as an interaction leaves waiting or the view unmounts", async () => {
  const lifetimes = createLifetimes();
  const ui$ = defineTripUI(lifetimes);
  const open = interaction(planTrip.id, { from: "Oslo" });
  const ui = render(
    <StrictMode>
      <ToolView part={running([open])} tools={[ui$]} />
    </StrictMode>,
  );
  await ui.findByRole("button", { name: "Leave Oslo" });
  // StrictMode's simulated remount is balanced: exactly one run stays active.
  expect(lifetimes.starts - lifetimes.cleanups).toBe(1);
  ui.unmount();
  expect(lifetimes.starts).toBeGreaterThan(0);
  expect(lifetimes.cleanups).toBe(lifetimes.starts);

  const leaving = createLifetimes();
  const leavingUI = defineTripUI(leaving);
  const view = (child: ToolInteractionView) => (
    <StrictMode>
      <ToolView part={running([child])} tools={[leavingUI]} />
    </StrictMode>
  );
  const second = render(view(open));
  try {
    await second.findByRole("button", { name: "Leave Oslo" });
    expect(leaving.starts - leaving.cleanups).toBe(1);
    // Another tab replied: the interaction leaves waiting while this view stays mounted.
    second.rerender(
      view({
        ...open,
        state: "replied",
        canRespond: false,
        outcome: { ok: true, value: { to: "Bergen", nights: 1 } },
      }),
    );
    expect(leaving.cleanups).toBe(leaving.starts);
    expect(second.getByText("Trip replied")).toBeTruthy();
    expect(second.queryByRole("button", { name: "Leave Oslo" })).toBeNull();
  } finally {
    second.unmount();
  }
});

it("declines directly from a single-step component and omits onDecline when unsupported", async () => {
  const declines: unknown[] = [];
  const supported = interaction(
    pickColor.id,
    { prompt: "Pick red" },
    {
      decline: async (error) => {
        declines.push(error);
      },
    },
  );
  const ui = render(<ToolView part={running([supported])} tools={[tripUI]} />);
  fireEvent.click(ui.getByRole("button", { name: "No color" }));
  await act(async () => {});
  expect(declines).toEqual([{ reason: "no color" }]);
  ui.unmount();

  // A source without `decline` omits `onDecline` so components can hide their decline control cleanly.
  const unsupported = interaction(pickColor.id, { prompt: "Pick red" });
  const other = render(<ToolView part={running([unsupported])} tools={[tripUI]} />);
  try {
    expect(other.getByRole("button", { name: "Pick red" })).toBeTruthy();
    expect(other.queryByRole("button", { name: "No color" })).toBeNull();
  } finally {
    other.unmount();
  }
});

it("reports ctx.decline on a source without decline through onError instead of blanking", async () => {
  const failures: ToolUIError[] = [];
  const responses: unknown[] = [];
  const declining = defineToolUI(contract, {
    interactions: {
      *planTrip(_input, ctx) {
        yield* ctx.render(Step, { label: "Decline trip" });
        return ctx.decline({ reason: "no stay" });
      },
    },
  });
  const trip = interaction(
    planTrip.id,
    { from: "Oslo" },
    {
      respond: async (value) => {
        responses.push(value);
      },
    },
  );
  const ui = render(
    <StrictMode>
      <ToolView
        part={running([trip])}
        tools={[declining]}
        onError={(failure) => failures.push(failure)}
      />
    </StrictMode>,
  );
  try {
    fireEvent.click(await ui.findByRole("button", { name: "Decline trip" }));
    const alert = await ui.findByRole("alert");
    expect(alert.textContent).toContain("Decline is not supported");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ program: contract.id, interaction: trip.id });
    expect(responses).toEqual([]);
  } finally {
    ui.unmount();
  }
});

it("matches a pre-admission tool part by its contract name so copy renders immediately", () => {
  const frames: ToolUIRenderProps[] = [];
  const renderTool = (props: ToolUIRenderProps) => {
    frames.push(props);
    return (
      <article>
        {props.copy?.label}: {props.part.phase === "starting" && props.copy?.working}
      </article>
    );
  };
  const starting: ToolPart = {
    type: "tool",
    id: "call:starting",
    name: contract.name!,
    invocation: { kind: "model", callId: "call:starting" },
    parts: [],
    phase: "starting",
    state: "pending",
  };
  expect(starting.program).toBeUndefined();
  expect(
    renderToStaticMarkup(<ToolView part={starting} tools={[tripUI]} renderTool={renderTool} />),
  ).toBe("<article>Trip: Planning a trip…</article>");
  expect(frames.at(-1)?.copy).toMatchObject({ label: "Trip", working: "Planning a trip…" });
});

it("renders synchronous results on the first render and passes null result slots without a renderer", async () => {
  const withResult = <ToolView part={completed({ label: "sync" })} tools={[tripUI]} />;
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
  const asyncUI = defineToolUI(asyncContract, { result: ({ value }) => <output>{value}</output> });
  const asyncTree = (
    <ToolView part={completed({ label: "later" }, asyncContract.id)} tools={[asyncUI]} />
  );
  expect(renderToStaticMarkup(asyncTree)).toBe("");
  const asyncUi = render(asyncTree);
  expect(await asyncUi.findByText("async later")).toBeTruthy();
  asyncUi.unmount();

  // `renderTool` only receives a result node when a `result` renderer exists.
  const slots: { program?: string; result: ReactNode }[] = [];
  const renderTool = ({ part, result }: ToolUIRenderProps) => {
    slots.push({ program: part.program, result });
    return <article>{result}</article>;
  };
  const noResult = defineToolUI(asyncContract, {});
  const parts: ToolPart[] = [
    completed({ label: "kept" }),
    completed({ label: "none" }, asyncContract.id),
    completed({ label: "unregistered" }, "acceptance/tool-ui/unregistered/1"),
  ];
  const tools = [tripUI, noResult];
  const tree = render(
    <>
      {parts.map((part) => (
        <ToolView key={part.id} part={part} tools={tools} renderTool={renderTool} />
      ))}
    </>,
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

  // Invalid completed results surface the invalid-result fallback even when no `result` renderer is registered.
  const noResultStrict = defineToolUI(contract, {});
  const invalidNoRenderer = render(
    <ToolView part={completed({ label: 123 })} tools={[noResultStrict]} />,
  );
  try {
    expect(invalidNoRenderer.getByRole("alert").textContent).toBe(
      "Invalid result for acceptance/tool-ui/1",
    );
  } finally {
    invalidNoRenderer.unmount();
  }
});

it("renders summaries for in-flight replies whose response schema validates asynchronously", async () => {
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
  const choiceUI = defineToolUI(choiceContract, {
    summary: {
      choose: (props) =>
        props.phase === "sending" ? (
          <p>
            {props.phase}: {props.value}
          </p>
        ) : null,
    },
  });
  const sending = interaction(
    asyncChoice.id,
    { prompt: "Choose" },
    {
      program: choiceContract.id,
      delivery: "sending",
      canRespond: false,
      submitted: { ok: true, value: "blue" },
    },
  );
  const ui = render(
    <ToolView part={{ ...running([sending]), program: choiceContract.id }} tools={[choiceUI]} />,
  );
  try {
    expect((await ui.findByText(/^sending:/)).textContent).toBe("sending: validated blue");
  } finally {
    ui.unmount();
  }
});

it("lets a custom fallback replace every default status and alert node", async () => {
  const seen: ToolViewFallback["kind"][] = [];
  const fallback = (info: ToolViewFallback) => {
    seen.push(info.kind);
    return <em>custom {info.kind}</em>;
  };
  const failing = defineToolUI(contract, {
    interactions: {
      *planTrip(_input, _ctx) {
        throw new Error("Trip exploded");
      },
    },
    result: ({ value }) => <output>{value}</output>,
  });
  const part = running([
    interaction(planTrip.id, { from: "Oslo" }),
    interaction(pickColor.id, { prompt: "Unregistered" }),
    interaction("future/effect", {}, { id: "future", program: "future/program" }),
  ]);
  const ui = render(
    <>
      <ToolView part={part} tools={[failing]} fallback={fallback} onError={() => {}} />
      <ToolView part={completed({ label: 5 })} tools={[failing]} fallback={fallback} />
    </>,
  );
  try {
    expect(await ui.findByText("custom error")).toBeTruthy();
    expect(ui.getByText("custom unregistered-interaction")).toBeTruthy();
    expect(ui.getByText("custom unregistered-tool")).toBeTruthy();
    expect(await ui.findByText("custom invalid-result")).toBeTruthy();
    expect(ui.queryByRole("status")).toBeNull();
    expect(ui.queryByRole("alert")).toBeNull();
    expect(new Set(seen)).toEqual(
      new Set(["error", "unregistered-interaction", "unregistered-tool", "invalid-result"]),
    );
  } finally {
    ui.unmount();
  }
});

it("validates completed results once and passes null result while an async schema is pending", async () => {
  let validations = 0;
  let release!: (value: StandardSchemaV1.Result<string>) => void;
  const asyncResult: StandardSchemaV1<unknown, string> = {
    "~standard": {
      version: 1,
      vendor: "acceptance",
      validate() {
        validations++;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    },
  };
  const asyncContract = defineToolContract({
    id: "acceptance/tool-ui/single-pass-async/1",
    parameters: z.object({}),
    result: asyncResult,
  });
  const asyncUI = defineToolUI(asyncContract, {
    result: ({ value }) => <output>{value}</output>,
  });
  const seenResults: (ReactNode | null)[] = [];
  const ui = render(
    <ToolView
      part={completed({ raw: 1 }, asyncContract.id)}
      tools={[asyncUI]}
      renderTool={({ result }) => {
        seenResults.push(result);
        return <div>{result}</div>;
      }}
    />,
  );
  try {
    expect(validations).toBe(1);
    expect(seenResults.at(-1)).toBeNull();
    await act(async () => {
      release({ value: "READY" });
    });
    expect(ui.getByText("READY")).toBeTruthy();
    expect(validations).toBe(1);
    expect(seenResults.at(-1)).not.toBeNull();
  } finally {
    ui.unmount();
  }
});

it("advances local intermediate generator steps during a canRespond dip and flushes terminal settlement when permission returns", async () => {
  const responses: unknown[] = [];
  let triggerLocalAdvance!: () => void;

  function AutoStep({ onRespond }: { readonly onRespond: (value: "done") => void }) {
    triggerLocalAdvance = () => onRespond("done");
    return <p>Animating…</p>;
  }

  function StrictConfirm({
    label,
    isDisabled,
    onRespond,
  }: {
    readonly label: string;
    readonly isDisabled: boolean;
    readonly onRespond: (value: { readonly to: string; readonly nights: number }) => void;
  }) {
    return (
      <button disabled={isDisabled} onClick={() => onRespond({ to: label, nights: 3 })}>
        Confirm {label}
      </button>
    );
  }

  const wizard = defineToolUI(contract, {
    interactions: {
      *planTrip(input, ctx) {
        yield* ctx.render(AutoStep, {});
        // StrictConfirm requires `isDisabled: boolean`, which ctx.render injects automatically.
        return yield* ctx.render(StrictConfirm, { label: input.from });
      },
    },
  });

  const tree = (canRespond: boolean) => (
    <ToolView
      part={running([
        interaction(
          planTrip.id,
          { from: "Bergen" },
          {
            canRespond,
            respond: async (value) => {
              responses.push(value);
            },
          },
        ),
      ])}
      tools={[wizard]}
    />
  );

  const ui = render(tree(false));
  try {
    await ui.findByText("Animating…");
    // Local intermediate step advances even while `canRespond` is false.
    await act(async () => {
      triggerLocalAdvance();
    });
    const confirm = await ui.findByRole("button", { name: "Confirm Bergen" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    expect(responses).toEqual([]);

    // Restoring `canRespond` enables Confirm and delivers the reply cleanly.
    ui.rerender(tree(true));
    expect(confirm.hasAttribute("disabled")).toBe(false);
    fireEvent.click(confirm);
    await act(async () => {});
    expect(responses).toEqual([{ to: "Bergen", nights: 3 }]);
  } finally {
    ui.unmount();
  }
});
