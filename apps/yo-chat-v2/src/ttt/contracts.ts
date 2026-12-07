import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineToolContract } from "@sweatpan.ts/tools/internal";

export const tttSeat = z.enum(["X", "O"]);
export const tttBoard = z.array(tttSeat.nullable()).length(9);
export const tttResult = z.object({ board: tttBoard, winner: tttSeat.nullable() });

export type TttSeat = z.infer<typeof tttSeat>;
export type TttBoard = z.infer<typeof tttBoard>;

export const pickMove = defineEffect({
  key: "yo-chat/ttt/pick-move/1",
  context: z.object({ board: tttBoard, seat: tttSeat }),
  response: z.object({ position: z.number().int().min(0).max(8) }),
});

/** Browser-safe contract shared between the server game loop and the React board plugin. */
export const playTttContract = defineToolContract({
  id: "yo-chat/ttt/play/1",
  name: "play_ttt",
  description:
    "Play a two-player game of tic-tac-toe. Both X and O choose moves on an interactive board.",
  parameters: z.object({}),
  elicits: { pickMove },
  result: tttResult,
});
