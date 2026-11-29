import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/agent";
import { chooseCard, pickCardContract, playingCard } from "../cards/contracts.ts";

export { chooseCard };

export const drawCards = defineEffect({
  key: "yo-chat/cards/draw/1",
  context: z.number().int().min(1).max(10),
  response: z.array(playingCard),
});

export const pickCard = pickCardContract.withCapabilities({ draw: drawCards }).execute(function* (
  { count },
  ctx,
) {
  const cards = yield* ctx.call.draw(count);
  const card = yield* ctx.ask.chooseCard({
    prompt: `Pick one of these ${cards.length} cards:`,
    cards,
  });
  return { card };
});
