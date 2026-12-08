import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool } from "@sweatpan.ts/tools";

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

/** Single-file tool definition: `@sweatpan.ts/vite` strips `.execute(...)` and `lines` in browser bundles. */
export const playTtt = defineTool("yo-chat/ttt/play/1")
  .named("play_ttt")
  .description(
    "Play a two-player game of tic-tac-toe. Both X and O choose moves on an interactive board.",
  )
  .parameters(z.object({}))
  .elicits({ pickMove })
  .result(tttResult)
  .execute(function* (_input, ctx) {
    const board: TttBoard = Array.from({ length: 9 }, () => null);
    let seat: TttSeat = "X";
    while (true) {
      const move = yield* ctx.ask.pickMove({ board: [...board], seat });
      if (board[move.position] !== null) {
        continue;
      }
      board[move.position] = seat;
      if (lines.some((line) => line.every((position) => board[position] === seat))) {
        return { board, winner: seat };
      }
      if (board.every((square) => square !== null)) {
        return { board, winner: null };
      }
      seat = seat === "X" ? "O" : "X";
    }
  });
