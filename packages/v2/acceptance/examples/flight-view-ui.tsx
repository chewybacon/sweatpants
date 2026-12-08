import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { defineToolUI, ToolView } from "@sweatpan.tsx/chat";
import { createChatContext } from "@sweatpan.tsx/chat/internal";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ToolInteractionView, ToolPart } from "@sweatpan.ts/chat-client";
import type {
  FlightClient,
  FlightPart,
  FlightView,
  FlightCommand,
  FlightReceipt,
} from "./flight-view-contract.ts";
import {
  chooseFlightContract as chooseFlight,
  saveItineraryContract as saveItinerary,
} from "./flight-tool-contracts.ts";
import { flightPartLabel } from "./flight-view-presentation.ts";

export const { ChatProvider, useChat } = createChatContext<
  FlightView,
  FlightCommand,
  FlightReceipt
>();

function ActionButton<T>({
  label,
  value,
  onRespond,
}: {
  readonly label: string;
  readonly value: T;
  readonly onRespond: (value: T) => void;
}) {
  return <button onClick={() => onRespond(value)}>{label}</button>;
}

const tools = [
  defineToolUI(chooseFlight, {
    interactions: {
      *pickFlight(flights, ctx) {
        const flight = flights[0]?.id;
        return yield* ctx.render(ActionButton<"flight-1" | "flight-2">, {
          label: "Answer flight",
          value: flight === "flight-2" ? "flight-2" : "flight-1",
        });
      },
      *pickSeat(input, ctx) {
        const seat = input.seats[0];
        return yield* ctx.render(ActionButton<"2A" | "2B">, {
          label: "Answer seat",
          value: seat === "2B" ? "2B" : "2A",
        });
      },
    },
    summary: {
      pickFlight: (props) => (
        <button disabled>
          {props.phase === "replied" ? `Selected flight ${props.value}` : "Answer flight"}
        </button>
      ),
      pickSeat: (props) => (
        <button disabled>
          {props.phase === "replied" ? `Selected seat ${props.value}` : "Answer seat"}
        </button>
      ),
    },
  }),
  defineToolUI(saveItinerary, {
    interactions: {
      *confirmSave(_input, ctx) {
        return yield* ctx.render(ActionButton<"save">, { label: "Answer save", value: "save" });
      },
    },
    summary: {
      confirmSave: (props) => (
        <button disabled>{props.phase === "replied" ? "Saved" : "Answer save"}</button>
      ),
    },
  }),
];

/** Wrap one interaction in the tool part `<ToolView>` renders. */
function interactionPart(interaction: ToolInteractionView): ToolPart {
  return {
    type: "tool",
    id: interaction.id,
    name: interaction.program,
    program: interaction.program,
    invocation: { kind: "owned", execution: interaction.execution },
    parts: [{ type: "interaction", interaction }],
    phase: interaction.state === "waiting" ? "awaiting-input" : "running",
    state: "running",
  };
}

/** The application still owns observation, commands and advancement. */
export function FlightPanel({ client }: { readonly client: FlightClient }) {
  return (
    <ChatProvider client={client}>
      <FlightPresentation client={client} />
    </ChatProvider>
  );
}

function FlightPresentation({ client }: { client: FlightClient }) {
  const { view, answer, refresh } = useChat();
  const [delivery, setDelivery] = useState<{ id: string; failed: boolean; value: unknown }>();
  const [error, setError] = useState<string>();
  const owner = useRef({ client, live: true, busy: false });
  useEffect(() => {
    const session = { client, live: true, busy: false };
    owner.current = session;
    return () => {
      session.live = false;
    };
  }, [client]);
  // This adapter translates this application's validated conversation vocabulary;
  // it is not a new generic conversation or delivery protocol.
  const interactions = useMemo(() => {
    const entries = new Map<string, ToolInteractionView>();
    function collect(parts: readonly FlightPart[], invocation: string) {
      for (const part of parts) {
        if ("parts" in part) {
          collect(part.parts, part.type === "tool-call" ? part.id : invocation);
        }
        if (part.type !== "question") {
          continue;
        }
        const target = view?.questions.find((target) => target.id === part.id);
        const effect =
          part.kind === "flight"
            ? chooseFlight.elicits.pickFlight
            : part.kind === "seat"
              ? chooseFlight.elicits.pickSeat
              : saveItinerary.elicits.confirmSave;
        const value =
          part.state !== "answered"
            ? undefined
            : part.kind === "flight"
              ? part.response.flight
              : part.kind === "seat"
                ? part.response.seat
                : "save";
        entries.set(part.id, {
          id: part.id,
          execution: invocation,
          program: part.kind === "save" ? saveItinerary.id : chooseFlight.id,
          effect: effect.id,
          input: part.kind === "flight" ? part.question.choices : part.question,
          state:
            part.state === "answered"
              ? "replied"
              : part.state === "cancelled"
                ? "cancelled"
                : "waiting",
          delivery:
            delivery?.id === part.id ? (delivery.failed ? "unconfirmed" : "sending") : "idle",
          canRespond: !!target && !delivery,
          submitted: delivery?.id === part.id ? { ok: true, value: delivery.value } : undefined,
          outcome: part.state === "answered" ? { ok: true, value } : undefined,
          async respond(value) {
            const session = owner.current;
            const current = client
              .getSnapshot()
              .view?.questions.find((question) => question.id === part.id);
            if (
              !target ||
              !session.live ||
              session.client !== client ||
              session.busy ||
              delivery ||
              JSON.stringify(current) !== JSON.stringify(target)
            ) {
              return;
            }
            session.busy = true;
            let sent = false;
            setError(undefined);
            try {
              let command: FlightCommand;
              if (part.kind === "flight") {
                command = {
                  kind: "flight",
                  target,
                  value: { flight: await decode(chooseFlight.elicits.pickFlight.response!, value) },
                };
              } else if (part.kind === "seat") {
                command = {
                  kind: "seat",
                  target,
                  value: { seat: await decode(chooseFlight.elicits.pickSeat.response!, value) },
                };
              } else {
                await decode(saveItinerary.elicits.confirmSave.response!, value);
                command = { kind: "save", target, value: { confirm: true } };
              }
              if (
                !session.live ||
                owner.current !== session ||
                JSON.stringify(
                  client.getSnapshot().view?.questions.find((question) => question.id === part.id),
                ) !== JSON.stringify(target)
              ) {
                return;
              }
              sent = true;
              setDelivery({ id: part.id, failed: false, value });
              await answer(command);
              if (session.live && owner.current === session) {
                await refresh();
                session.busy = false;
                setDelivery(undefined);
              }
            } catch {
              if (session.live && owner.current === session) {
                if (sent) {
                  setDelivery({ id: part.id, failed: true, value });
                } else {
                  setError("Invalid flight response");
                }
              }
            } finally {
              if (!sent) {
                session.busy = false;
              }
            }
          },
        });
      }
    }
    collect(view?.messages ?? [], "conversation");
    return entries;
  }, [view, answer, refresh, delivery, client]);
  return (
    <>
      <FlightMessages interactions={interactions} />
      {error && <p role="alert">{error}</p>}
      {delivery?.failed && (
        <p role="alert">Answer not confirmed. Reconnect before choosing again.</p>
      )}
    </>
  );
}

export function FlightMessages({
  interactions,
}: {
  /** Session-bound interactions by question ID; omit to render labels only. */
  readonly interactions?: ReadonlyMap<string, ToolInteractionView>;
}) {
  const { view } = useChat();
  function render(parts: readonly FlightPart[]): ReactNode {
    return parts.map((part) => {
      const interaction = part.type === "question" ? interactions?.get(part.id) : undefined;
      return (
        <section key={part.id} data-node={part.id}>
          <p>{flightPartLabel(part)}</p>
          {interaction && <ToolView part={interactionPart(interaction)} tools={tools} />}
          {"parts" in part && render(part.parts)}
        </section>
      );
    });
  }
  return <div>{view && render(view.messages)}</div>;
}

async function decode<A, R>(schema: StandardSchemaV1<A, R>, input: unknown): Promise<R> {
  const result = await schema["~standard"].validate(input);
  if (result.issues) {
    throw new Error("Invalid flight response");
  }
  return result.value;
}
