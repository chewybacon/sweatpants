import { implementTool } from "@sweatpan.ts/agent";
import { bookFlight } from "../tools/book-flight.ts";
import { mockFlightSearch, mockSeatMap, generateTicketNumber } from "./flight-services.ts";

/** Exhaustive capability implementation for bookFlight, with injectable services for tests. */
export function createFlightEffects(
  overrides: Partial<{
    search: typeof mockFlightSearch;
    seats: typeof mockSeatMap;
    ticket: typeof generateTicketNumber;
  }> = {},
) {
  const services = {
    search: mockFlightSearch,
    seats: mockSeatMap,
    ticket: generateTicketNumber,
    ...overrides,
  };
  return implementTool(bookFlight, {
    searchFlights: ({ from, destination }) => services.search(from, destination),
    loadSeats: () => services.seats(),
    issueTicket: () => services.ticket(),
  });
}
