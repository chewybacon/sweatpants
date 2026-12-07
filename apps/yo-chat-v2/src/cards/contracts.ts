import { z } from "zod";
import { defineEffect, reject } from "@sweatpan.ts/core";
import { defineToolContract } from "@sweatpan.ts/tools/internal";

export const playingCard = z.object({
  rank: z.string(),
  suit: z.string(),
  display: z.string(),
});
export type PlayingCard = z.infer<typeof playingCard>;

export const selectionInput = z.object({
  prompt: z.string(),
  cards: z.array(playingCard),
});

export const cardResult = z.object({ card: playingCard });

export const chooseCard = defineEffect({
  key: "yo-chat/cards/choose/1",
  context: selectionInput,
  response: playingCard,
  resolve: (context, selected) =>
    context.cards.find(
      (card) =>
        card.rank === selected.rank &&
        card.suit === selected.suit &&
        card.display === selected.display,
    ) ?? reject("Selected card was not offered"),
});

/** Browser-safe contract shared between the server tool body and the React UI plugin. */
export const pickCardContract = defineToolContract({
  id: "yo-chat/cards/pick/2",
  name: "pick_card",
  description: "Draw random playing cards and let the user choose one using an interactive picker.",
  parameters: z.object({ count: z.number().int().min(1).max(10).default(3) }),
  elicits: { chooseCard },
  result: cardResult,
});
