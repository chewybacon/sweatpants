import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/agent";
import {
  bookFlightContract,
  flight,
  pickFlight,
  pickSeat,
  route,
  seatMap,
} from "../flights/contracts.ts";

export { pickFlight, pickSeat };

export const searchFlights = defineEffect({
  key: "yo-chat/flights/search/1",
  context: route,
  response: z.array(flight),
});

export const loadSeats = defineEffect({
  key: "yo-chat/flights/seats/1",
  context: flight,
  response: seatMap,
});

export const travelTip = defineEffect({
  key: "yo-chat/flights/tip/1",
  context: route,
  response: z.string(),
});

export const issueTicket = defineEffect({
  key: "yo-chat/flights/ticket/1",
  context: z.object({ flight, seat: z.string(), route }),
  response: z.string(),
});

export const bookFlight = bookFlightContract
  .withCapabilities({ searchFlights, loadSeats, travelTip, issueTicket })
  .execute(function* (route, ctx) {
    const flights = yield* ctx.call.searchFlights(route);
    const flight = yield* ctx.ask.pickFlight({ route, flights });
    const seatMap = yield* ctx.call.loadSeats(flight);
    const seat = yield* ctx.ask.pickSeat({ flight, seatMap });
    const travelTip = yield* ctx.call.travelTip(route);
    const ticket = yield* ctx.call.issueTicket({ flight, seat, route });
    return { ticket, flight, seat, route, travelTip };
  });
