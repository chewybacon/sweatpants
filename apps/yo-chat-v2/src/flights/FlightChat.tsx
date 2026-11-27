import { Text } from "@astryxdesign/core/Text";
import { booking } from "./contracts.ts";
import { bookFlight } from "../tools/book-flight.ts";
import type { HttpChatEnvironment } from "@sweatpan.ts/chat-client";
import { ChatDemoPage } from "../chat/ChatDemoPage.tsx";

import { flightUI } from "./flight-ui.tsx";
const config = { endpoint: "/api/flight-chat", tools: [bookFlight] };
const plugins = [flightUI];
export function FlightChat({
  fetch,
  environment,
}: {
  fetch?: typeof globalThis.fetch;
  environment?: HttpChatEnvironment;
}) {
  return (
    <ChatDemoPage
      fetch={fetch}
      config={config}
      environment={environment}
      renderResult={(value) => <FlightResult value={value} />}
      plugins={plugins}
      showToolLabel={false}
      title="Flight Booking"
      subtitle="Choose your flight. Find your seat. We’ll take care of the details."
      emptyTitle="Where are you headed?"
      emptyDescription="Choose a flight and seat, get a travel tip, and keep your itinerary in the conversation."
      placeholder="Where would you like to fly?"
      waitingLabel="Your choices are saved as you go. Complete the step above to continue."
      toolLabel="Book flight"
      workingLabel="Searching flights…"
      completedLabel="Demo booking recorded"
      suggestions={[
        { label: "NYC to LA", prompt: "Book a flight from NYC to Los Angeles" },
        { label: "SFO to Seattle", prompt: "I need to fly from San Francisco to Seattle" },
      ]}
    />
  );
}

function FlightResult({ value }: { value: unknown }) {
  const result = booking.parse(value);
  return (
    <Text>
      {result.flight.airline} {result.flight.flightNumber} · Seat {result.seat} · {result.ticket}.{" "}
      {result.travelTip}
    </Text>
  );
}
