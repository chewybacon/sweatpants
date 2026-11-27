import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool } from "@sweatpan.ts/tools";

export const tttSeat = z.enum(["X", "O"]);
export const tttBoard = z.array(tttSeat.nullable()).length(9);
export const tttResult = z.object({ board: tttBoard, winner: tttSeat.nullable() });
export const pickMove = defineEffect({
  key: "yo-chat/ttt/pick-move/1",
  context: z.object({ board: tttBoard, seat: tttSeat }),
  response: z.object({ position: z.number().int().min(0).max(8) }),
});

const lines = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
] as const;

/** Both seats use the same UI elicitation; occupied choices leave the turn unchanged. */
export const playTtt = defineTool("play_ttt")
  .description(
    "Play a two-player game of tic-tac-toe. Both X and O choose moves on an interactive board.",
  )
  .parameters(z.object({}))
  .elicits({ pickMove })
  .execute(function* (_input, ctx) {
    const board: z.infer<typeof tttBoard> = Array.from({ length: 9 }, () => null);
    let seat: z.infer<typeof tttSeat> = "X";
    while (true) {
      const move = yield* ctx.elicit("pickMove", { board: [...board], seat });
      if (!move.ok) {
        throw new Error("No move was selected");
      }
      if (board[move.value.position] !== null) {
        continue;
      }
      board[move.value.position] = seat;
      if (lines.some((line) => line.every((position) => board[position] === seat))) {
        return { board, winner: seat };
      }
      if (board.every((square) => square !== null)) {
        return { board, winner: null };
      }
      seat = seat === "X" ? "O" : "X";
    }
  });
