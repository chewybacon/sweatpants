import { drainSample, type ChatAppSetupContext } from "@sweatpan.ts/agent";
import {
  searchFlights,
  loadSeats,
  issueTicket,
  travelTip,
  pickFlight,
  pickSeat,
} from "../tools/book-flight.ts";
import {
  flightChoice,
  flightInput,
  seatChoice,
  seatInput,
  offeredFlight,
  availableSeat,
} from "../flights/contracts.ts";
import { mockFlightSearch, mockSeatMap, generateTicketNumber } from "./flight-services.ts";

/** Injectable demo services let acceptance journeys count actual recorded effects. */
export function createFlightChatSetup(
  services = { search: mockFlightSearch, seats: mockSeatMap, ticket: generateTicketNumber },
) {
  return function* <Y>({ conversation, installEffects, sampling }: ChatAppSetupContext<Y>) {
    installEffects(function* (effects) {
      yield* effects.install(searchFlights, function* ({ from, destination }) {
        return { ok: true, value: services.search(from, destination) };
      });
      yield* effects.install(loadSeats, function* () {
        return { ok: true, value: services.seats() };
      });
      yield* effects.install(issueTicket, function* () {
        return { ok: true, value: services.ticket() };
      });
      yield* effects.install(travelTip, function* ({ destination }) {
        const result = yield* drainSample(
          sampling.stream({
            round: 0,
            tools: [],
            history: [
              {
                role: "user",
                content: `Give one brief travel tip for arriving in ${destination}.`,
              },
            ],
          }),
        );
        if (!result.ok) {
          throw new Error("Travel tip sampling failed");
        }
        return {
          ok: true,
          value: result.value.response.message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join(""),
        };
      });
    });
    yield* conversation.around({
      *answer([input], next) {
        const questions = yield* conversation.operations.interactions(input.root);
        const question = questions.find(
          (candidate) =>
            candidate.execution === input.execution &&
            candidate.grant.requestId === input.grant.requestId &&
            candidate.grant.resolutionId === input.grant.resolutionId,
        );
        if (
          question?.declaration.id === pickFlight.id &&
          !offeredFlight(flightInput.parse(question.input), flightChoice.parse(input.value))
        ) {
          throw new Error("Selection was not offered or is unavailable");
        }
        if (
          question?.declaration.id === pickSeat.id &&
          !availableSeat(seatInput.parse(question.input), seatChoice.parse(input.value))
        ) {
          throw new Error("Selection was not offered or is unavailable");
        }
        return yield* next(input);
      },
    });
  };
}

/** Default simulated services for the application route. */
export function* setupFlightChat<Y>(context: ChatAppSetupContext<Y>) {
  yield* createFlightChatSetup()(context);
}
