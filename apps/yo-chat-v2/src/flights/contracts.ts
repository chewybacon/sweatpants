import { z } from "zod";
import { defineEffect, reject } from "@sweatpan.ts/core";
import { defineToolContract } from "@sweatpan.ts/tools/internal";

export const flight = z.object({
  id: z.string(),
  airline: z.string(),
  flightNumber: z.string(),
  departure: z.string(),
  arrival: z.string(),
  duration: z.string(),
  price: z.number(),
});
export const route = z.object({ from: z.string().min(1), destination: z.string().min(1) });
export const seatMap = z.object({
  rows: z.number().int().min(1).max(30),
  seatsPerRow: z.array(z.string()),
  taken: z.array(z.string()),
});
export const flightChoice = z.object({ flightId: z.string() });
export const seatChoice = z.object({ row: z.number().int().min(1), seat: z.string() });
export const flightInput = z.object({ route, flights: z.array(flight) });
export const seatInput = z.object({ flight, seatMap });
export const booking = z.object({
  ticket: z.string(),
  flight,
  seat: z.string(),
  route,
  travelTip: z.string(),
});

export type Flight = z.infer<typeof flight>;
export type Route = z.infer<typeof route>;
export type SeatMap = z.infer<typeof seatMap>;
export type FlightChoice = z.infer<typeof flightChoice>;
export type SeatChoice = z.infer<typeof seatChoice>;

export function offeredFlight(
  input: z.infer<typeof flightInput>,
  value: z.infer<typeof flightChoice>,
) {
  return input.flights.find((candidate) => candidate.id === value.flightId);
}
export function availableSeat(input: z.infer<typeof seatInput>, value: z.infer<typeof seatChoice>) {
  return (
    value.row <= input.seatMap.rows &&
    input.seatMap.seatsPerRow.includes(value.seat) &&
    !input.seatMap.taken.includes(`${value.row}${value.seat}`)
  );
}

export const pickFlight = defineEffect({
  key: "yo-chat/flights/pick/1",
  context: flightInput,
  response: flightChoice,
  resolve: (context, selected) =>
    offeredFlight(context, selected) ?? reject("Selection was not offered or is unavailable"),
});

export const pickSeat = defineEffect({
  key: "yo-chat/flights/pick-seat/1",
  context: seatInput,
  response: seatChoice,
  resolve: (context, selected) =>
    availableSeat(context, selected)
      ? `${selected.row}${selected.seat}`
      : reject("Selection was not offered or is unavailable"),
});

/** Browser-safe contract shared between the server tool body and the React UI plugin. */
export const bookFlightContract = defineToolContract({
  id: "yo-chat/flights/book/1",
  name: "book_flight",
  description:
    "Search simulated flights and let the user select a flight and an available seat before issuing a demo ticket.",
  parameters: route,
  elicits: { pickFlight, pickSeat },
  result: booking,
});
