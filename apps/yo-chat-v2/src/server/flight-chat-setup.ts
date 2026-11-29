import { implementTool, sampleText } from "@sweatpan.ts/agent";
import { bookFlight } from "../tools/book-flight.ts";
import { mockFlightSearch, mockSeatMap, generateTicketNumber } from "./flight-services.ts";

/** Exhaustive capability implementation for bookFlight, with injectable services for tests. */
export function createFlightEffects(
  services = { search: mockFlightSearch, seats: mockSeatMap, ticket: generateTicketNumber },
) {
  return implementTool(bookFlight, {
    searchFlights: ({ from, destination }) => services.search(from, destination),
    loadSeats: () => services.seats(),
    issueTicket: () => services.ticket(),
    travelTip: ({ destination }, { sampling }) =>
      sampleText(sampling, `Give one brief travel tip for arriving in ${destination}.`),
  });
}
