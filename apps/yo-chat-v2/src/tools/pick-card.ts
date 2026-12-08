import { z } from "zod";
import { defineEffect, reject } from "@sweatpan.ts/core";
import { defineTool } from "@sweatpan.ts/tools";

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

export const drawCards = defineEffect({
  key: "yo-chat/cards/draw/1",
  context: z.number().int().min(1).max(10),
  response: z.array(playingCard),
});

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

/** Single-file tool definition: `@sweatpan.ts/vite` strips `.capabilities(...)` and `.execute(...)` in browser bundles. */
export const pickCard = defineTool("yo-chat/cards/pick/2")
  .named("pick_card")
  .description("Draw random playing cards and let the user choose one using an interactive picker.")
  .parameters(z.object({ count: z.number().int().min(1).max(10).default(3) }))
  .capabilities({ draw: drawCards })
  .elicits({ chooseCard })
  .result(cardResult)
  .execute(function* ({ count }, ctx) {
    const cards = yield* ctx.call.draw(count);
    const card = yield* ctx.ask.chooseCard({
      prompt: `Pick one of these ${cards.length} cards:`,
      cards,
    });
    return { card };
  });
