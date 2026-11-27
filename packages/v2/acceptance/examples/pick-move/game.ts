import { z } from "zod";
import { defineTool } from "@sweatpan.ts/tools";
import { defineEffect } from "@sweatpan.ts/core";

const seat = z.enum(["X", "O"]);
export type Seat = z.infer<typeof seat>;
export const move = z.object({ position: z.number().int().min(0).max(8) });
export type Move = z.infer<typeof move>;
export const turnSchema = z.object({
  seat,
  board: z.array(seat.nullable()).length(9),
  legalPositions: z.array(move.shape.position),
});
export type Turn = z.infer<typeof turnSchema>;
export const pickMove = defineEffect({
  key: "lineup/pick-move/1",
  context: turnSchema,
  response: move,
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
];
export type Result = { board: Turn["board"]; winner: Seat | "draw" };
export const referee = defineTool("lineup/referee/1")
  .parameters(z.object({}))
  .elicits({ pickMove })
  .execute(function* (_, ctx) {
    let board: Turn["board"] = Array(9).fill(null);
    let seat: Seat = "X";
    while (true) {
      const legalPositions = board.flatMap((cell, i) => (cell === null ? [i] : []));
      const answer = yield* ctx.elicit("pickMove", { board, seat, legalPositions });
      if (!answer.ok) {
        throw new Error("Move request failed", { cause: answer.error });
      }
      const { position } = answer.value;
      if (board[position] !== null) {
        continue;
      }
      board = board.map((cell, i) => (i === position ? seat : cell));
      if (lines.some((line) => line.every((i) => board[i] === seat))) {
        return { board, winner: seat } satisfies Result;
      }
      if (!board.includes(null)) {
        return { board, winner: "draw" as const };
      }
      seat = seat === "X" ? "O" : "X";
    }
  });
export const sampledPlayer = defineTool("lineup/sampled/1")
  .parameters(turnSchema)
  .samples()
  .execute(function* (input, ctx) {
    return yield* ctx.sample({
      prompt: `You play ${input.seat}. Board: ${JSON.stringify(input.board)}. Choose from ${input.legalPositions}.`,
      schema: move,
    });
  });
export const humanPlayer = defineTool("lineup/human/1")
  .parameters(turnSchema)
  .elicits({ pickMove })
  .execute(function* (input, ctx) {
    const answer = yield* ctx.elicit("pickMove", input);
    if (!answer.ok) {
      throw new Error("Player declined");
    }
    return answer.value;
  });
