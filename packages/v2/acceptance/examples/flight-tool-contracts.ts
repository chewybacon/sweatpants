import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineToolContract } from "@sweatpan.ts/tools/internal";
// Application vocabulary, not new sampling or booking framework contracts.
const pickFlight = defineEffect({
  key: "flight.pick-v1",
  context: z.array(z.object({ id: z.string(), airline: z.string() })),
  response: z.enum(["flight-1", "flight-2"]),
});
const pickSeat = defineEffect({
  key: "flight.seat-v1",
  context: z.object({ flight: z.string(), seats: z.array(z.string()) }),
  response: z.enum(["2A", "2B"]),
});
export const travelTipResult = z.object({
  text: z.string().min(1),
  model: z.object({ id: z.string(), api: z.string(), provider: z.string() }),
});
export const flightInput = z.object({ destination: z.string().min(1) });
export const flightResult = z.object({
  flight: z.enum(["flight-1", "flight-2"]),
  seat: z.enum(["2A", "2B"]),
  destination: z.string(),
  tip: travelTipResult,
});
export const saveInput = z.object({
  flight: z.enum(["flight-1", "flight-2"]),
  seat: z.enum(["2A", "2B"]),
});
const confirmSave = defineEffect({
  key: "flight.confirm-save-v1",
  context: saveInput,
  response: z.literal("save"),
});
export const itineraryResult = z.object({
  saved: z.literal(true),
  itinerary: z.object({ id: z.string() }),
});

export const chooseFlightContract = defineToolContract({
  id: "flight-choice-v1",
  parameters: flightInput,
  elicits: { pickFlight, pickSeat },
  result: flightResult,
});
export const saveItineraryContract = defineToolContract({
  id: "save-itinerary-v1",
  parameters: saveInput,
  elicits: { confirmSave },
  result: itineraryResult,
});
