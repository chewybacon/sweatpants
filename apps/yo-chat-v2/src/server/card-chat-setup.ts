import { isDeepStrictEqual } from "node:util";
import type { ChatAppSetupContext } from "@sweatpan.ts/agent";
import { playingCard, selectionInput } from "../cards/contracts.ts";
import { chooseCard } from "../tools/pick-card.ts";
import { installCardDeck } from "./card-capabilities.ts";

/** Install recorded card draws and reject choices outside the offered hand. */
export function* setupCardChat<Y>({ conversation, installEffects }: ChatAppSetupContext<Y>) {
  installEffects((effects) => installCardDeck({ effects }));
  yield* conversation.around({
    *answer([input], next) {
      const questions = yield* conversation.operations.interactions(input.root);
      const question = questions.find(
        (candidate) =>
          candidate.execution === input.execution &&
          candidate.grant.requestId === input.grant.requestId &&
          candidate.grant.resolutionId === input.grant.resolutionId &&
          candidate.declaration.id === chooseCard.id,
      );
      // Accepted retries have no open question. The conversation owns receipt validation.
      if (question) {
        const selected = playingCard.parse(input.value);
        if (
          !selectionInput
            .parse(question.input)
            .cards.some((card) => isDeepStrictEqual(card, selected))
        ) {
          throw new Error("Selected card was not offered");
        }
      }
      return yield* next(input);
    },
  });
}
