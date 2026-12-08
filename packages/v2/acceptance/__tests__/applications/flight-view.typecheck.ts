import { useChat as useFlightChat } from "../../examples/flight-view-ui.tsx";
import type { FlightClient, FlightTarget } from "../../examples/flight-view-contract.ts";

export function typedReplies(client: FlightClient, target: FlightTarget) {
  void client.respond({ kind: "flight", target, value: { flight: "flight-1" } });
  void client.respond({ kind: "seat", target, value: { seat: "2A" } });
  // @ts-expect-error Seat replies cannot be sent under the flight discriminator.
  void client.respond({ kind: "flight", target, value: { seat: "2A" } });
  // @ts-expect-error UI replies are structured commands, not arbitrary text.
  void client.respond({ kind: "seat", target, value: "2A" });
  // @ts-expect-error Confirmation requires the explicitly supported value.
  void client.respond({ kind: "save", target, value: { confirm: false } });
}

import type {
  FlightPart,
  FlightQuestionContract,
  FlightOutput,
} from "../../examples/flight-view-contract.ts";
import type { ConversationNode } from "@sweatpan.ts/chat-client/view";
import { materializeConversation } from "@sweatpan.ts/chat-client/view";

export function renderTypedInteraction(part: FlightPart) {
  if (part.type === "interaction" && part.kind === "seat") {
    const seats: readonly string[] = part.context.seats;
    if (part.state === "replied") {
      const selected: "2A" | "2B" = part.response.seat;
      // @ts-expect-error A seat interaction cannot carry a flight reply.
      void part.response.flight;
      return [seats, selected];
    }
    const absent: undefined = part.response;
    return absent;
  }
  return undefined;
}

export const wrongHistory: FlightPart = {
  type: "interaction",
  id: "q",
  kind: "seat",
  context: { flight: "flight-1", seats: ["2A"] },
  state: "replied",
  // @ts-expect-error Context and response must belong to the same interaction kind.
  response: { flight: "flight-1" },
};
// @ts-expect-error Replied history requires its typed response.
export const missingReply: FlightPart = {
  type: "interaction",
  id: "q",
  kind: "seat",
  context: { flight: "flight-1", seats: ["2A"] },
  state: "replied",
};
export const prematureReply: FlightPart = {
  type: "interaction",
  id: "q",
  kind: "seat",
  context: { flight: "flight-1", seats: ["2A"] },
  state: "waiting",
  // @ts-expect-error Waiting history cannot claim a completed reply.
  response: { seat: "2A" },
};
export const wrongNode: ConversationNode<FlightQuestionContract, FlightOutput> = {
  type: "interaction",
  id: "q",
  parentId: null,
  order: 0,
  kind: "seat",
  // @ts-expect-error Normalized records retain the same correlation before materialization.
  context: { choices: [] },
  state: "waiting",
};

export function materializedInteractions(
  nodes: readonly ConversationNode<FlightQuestionContract, FlightOutput>[],
) {
  for (const part of materializeConversation<FlightQuestionContract, FlightOutput>(nodes)) {
    renderTypedInteraction(part);
  }
}

// The application binding carries command types through context without casts.
export function useTypedFlightActions() {
  const { respond } = useFlightChat();
  return (target: FlightTarget) => {
    void respond({ kind: "seat", target, value: { seat: "2A" } });
    // @ts-expect-error Context binding preserves kind/value correlation.
    void respond({ kind: "seat", target, value: { flight: "flight-1" } });
  };
}
