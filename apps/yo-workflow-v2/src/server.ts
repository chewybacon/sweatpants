import { configureFramework } from "@sweatpan.ts/agent/infrastructure";
import { createEnvironment, lua } from "@sweatpan.ts/codemode/node";
import { bookFlight } from "../../yo-chat-v2/src/tools/book-flight.ts";
import { createFlightEffects } from "../../yo-chat-v2/src/server/flight-chat-setup.ts";
import { summarizeTrip } from "./travel.ts";

export function createTrips(
  database: string,
  simulation?: { tickets: string[] },
  language = lua(),
) {
  const framework = configureFramework({
    database,
    simulation: simulation && { responders: Object.values(bookFlight.elicits) },
    effects: createFlightEffects(
      simulation && {
        ticket() {
          const ticket = `SIM-${simulation.tickets.length + 1}`;
          simulation.tickets.push(ticket);
          return ticket;
        },
      },
    ),
    *sample() {
      return { ok: true, value: "Pack light and check in early." };
    },
    decide: {
      *decide() {
        return {
          answer: { type: "bool", probability: 0.95 },
          source: { api: "demo", provider: "local", model: "travel", responseModel: null },
          usage: null,
        };
      },
    },
  });
  return createEnvironment(framework, {
    language,
    tools: [bookFlight, summarizeTrip],
    revision: "demo-flights/1",
  });
}
