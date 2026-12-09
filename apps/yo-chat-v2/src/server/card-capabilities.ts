import { randomInt } from "node:crypto";
import { implementTool } from "@sweatpan.ts/agent";
import { pickCard } from "../tools/pick-card.ts";

/** Exhaustive capability implementation for pickCard's deck draw (works in chat and standalone hosts). */
export const installCardDeck = implementTool(pickCard, {
  draw(count) {
    const deck = ["spades", "hearts", "diamonds", "clubs"].flatMap((suit, index) =>
      ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"].map((rank) => ({
        rank,
        suit,
        display: `${rank}${["♠", "♥", "♦", "♣"][index]}`,
      })),
    );
    for (let i = deck.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [deck[i], deck[j]] = [deck[j]!, deck[i]!];
    }
    return deck.slice(0, count);
  },
});
