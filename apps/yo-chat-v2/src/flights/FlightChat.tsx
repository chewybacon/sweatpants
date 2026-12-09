import { ChatDemoPage, type ChatPageOverrides } from "../chat/ChatDemoPage.tsx";
import { flightUI } from "./flight-ui.tsx";

const tools = [flightUI];

const copy = {
  title: "Flight Booking",
  subtitle: "Choose your flight. Find your seat. We’ll take care of the details.",
  emptyTitle: "Where are you headed?",
  emptyDescription:
    "Choose a flight and seat, get a travel tip, and keep your itinerary in the conversation.",
  placeholder: "Where would you like to fly?",
  suggestions: [
    { label: "NYC to LA", prompt: "Book a flight from NYC to Los Angeles" },
    { label: "SFO to Seattle", prompt: "I need to fly from San Francisco to Seattle" },
  ],
};

export function FlightChat(props: ChatPageOverrides) {
  return <ChatDemoPage {...props} endpoint="/api/flight-chat" tools={tools} copy={copy} />;
}
