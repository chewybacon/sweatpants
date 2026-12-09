import {
  createElement,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import type { ToolInteractionView } from "@sweatpan.ts/chat-client";
import { isOpen } from "./interaction-phase.ts";
import {
  DECLINE_BRAND,
  type ErasedInteractionGenerator,
  type ErasedRenderContext,
  type InteractionInstruction,
} from "./types.ts";

interface ActiveStep {
  readonly id: number;
  readonly component: ComponentType<any>;
  readonly props: Record<string, unknown>;
  readonly onRespond: (value: unknown) => void;
  readonly settling?: boolean;
}

function isDecline(value: unknown): value is { readonly error: unknown } {
  return typeof value === "object" && value !== null && DECLINE_BRAND in value;
}

function runCleanup(cleanup: () => void) {
  try {
    cleanup();
  } catch (error) {
    console.error("Interaction cleanup failed:", error);
  }
}

/** Run one multi-step generator for an open interaction and return its current step.
 * Owned by the mounted slot: starts after commit while the interaction is waiting with idle
 * delivery, survives `canRespond` dips (local intermediate steps can advance while `isDisabled`
 * tracks `canRespond` reactively; if the generator returns a terminal reply while `!canRespond`,
 * delivery waits until `canRespond` returns), and runs `ctx.ensure` cleanups as soon as the
 * interaction leaves waiting or the slot unmounts. */
export function useInteractionGenerator(
  interaction: ToolInteractionView,
  generator: ErasedInteractionGenerator | undefined,
  report: (error: unknown) => void,
): ReactNode {
  const open = generator !== undefined && isOpen(interaction);
  const latest = useRef({ interaction, report });
  const [step, setStep] = useState<ActiveStep | null>(null);
  // Queued terminal value if the generator completed while `canRespond` was temporarily false.
  const pendingSettlement = useRef<{ readonly value: unknown } | null>(null);
  // Restart only when a finished run's reply was not accepted and the interaction is still open.
  const [run, setRun] = useState(0);
  useEffect(() => {
    latest.current = { interaction, report };
  });

  useEffect(() => {
    if (!open) {
      pendingSettlement.current = null;
      return;
    }
    let active = true;
    let current = 0;
    let iterator: Iterator<InteractionInstruction, unknown, unknown> | undefined;
    const cleanups: (() => void)[] = [];

    const finishRun = (clearStep: boolean) => {
      if (!active) {
        return;
      }
      active = false;
      const pending = iterator;
      iterator = undefined;
      if (pending?.return) {
        try {
          pending.return(undefined);
        } catch (error) {
          console.error("Interaction handler failed during cancellation:", error);
        }
      }
      while (cleanups.length) {
        runCleanup(cleanups.pop()!);
      }
      if (clearStep) {
        setStep(null);
      }
    };

    const fail = (error: unknown) => {
      pendingSettlement.current = null;
      iterator = undefined;
      finishRun(true);
      latest.current.report(error);
    };

    const settle = async (value: unknown) => {
      const view = latest.current.interaction;
      try {
        if (!isDecline(value)) {
          await view.respond(value);
        } else if (view.decline) {
          await view.decline(value.error);
        } else {
          throw new Error(
            `Decline is not supported by this source (${view.program}/${view.effect})`,
          );
        }
      } catch (error) {
        latest.current.report(error);
        return;
      }
      // An inert reply (session moved on before the click landed) leaves the interaction open.
      if (isOpen(latest.current.interaction)) {
        setStep(null);
        setRun((count) => count + 1);
      }
    };

    const advance = (resumed?: { readonly value: unknown }) => {
      if (!active || !iterator) {
        return;
      }
      try {
        let result = resumed ? iterator.next(resumed.value) : iterator.next();
        while (!result.done) {
          const instruction = result.value;
          if (instruction.kind === "ensure") {
            cleanups.push(instruction.cleanup);
            result = iterator.next(undefined);
            continue;
          }
          const id = ++current;
          let responded = false;
          const onRespond = (value: unknown) => {
            if (!active || responded || id !== current) {
              return;
            }
            responded = true;
            advance({ value });
          };
          setStep({
            id,
            component: instruction.component,
            props: instruction.props,
            onRespond,
          });
          return;
        }
        iterator = undefined;
        // Keep the last rendered step visible (disabled) until `open` leaves waiting so
        // there is no blank-card flash between clicking Continue and delivery starting.
        finishRun(false);
        setStep((prev) => (prev ? { ...prev, settling: true } : null));
        if (latest.current.interaction.canRespond) {
          void settle(result.value);
        } else {
          pendingSettlement.current = { value: result.value };
        }
      } catch (error) {
        fail(error);
      }
    };

    const ctx: ErasedRenderContext = {
      *render(component, props) {
        return yield { kind: "render", component, props };
      },
      *ensure(cleanup) {
        yield { kind: "ensure", cleanup };
      },
      decline: (error) => Object.freeze({ [DECLINE_BRAND]: true as const, error }),
      get interaction() {
        return latest.current.interaction;
      },
    };
    try {
      iterator = generator(latest.current.interaction.input, ctx);
    } catch (error) {
      fail(error);
      return;
    }
    advance();
    return () => {
      pendingSettlement.current = null;
      finishRun(true);
    };
  }, [open, generator, run]);

  // Flush a queued terminal settlement as soon as `canRespond` returns while still open.
  useEffect(() => {
    if (!open || !interaction.canRespond || !pendingSettlement.current) {
      return;
    }
    const { value } = pendingSettlement.current;
    pendingSettlement.current = null;
    const view = latest.current.interaction;
    void (async () => {
      try {
        if (!isDecline(value)) {
          await view.respond(value);
        } else if (view.decline) {
          await view.decline(value.error);
        } else {
          throw new Error(
            `Decline is not supported by this source (${view.program}/${view.effect})`,
          );
        }
      } catch (error) {
        latest.current.report(error);
        return;
      }
      if (isOpen(latest.current.interaction)) {
        setStep(null);
        setRun((count) => count + 1);
      }
    })();
  }, [open, interaction.canRespond]);

  if (!open || !step) {
    return null;
  }
  const disabled = !interaction.canRespond || Boolean(step.settling);
  return createElement(step.component, {
    ...step.props,
    key: step.id,
    isDisabled:
      step.props.isDisabled === undefined ? disabled : Boolean(step.props.isDisabled) || disabled,
    onRespond: step.onRespond,
  });
}
