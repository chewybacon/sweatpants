import {
  pickMove,
  playTttContract,
  tttBoard,
  tttSeat,
  type TttBoard,
  type TttSeat,
} from "../ttt/contracts.ts";

export { pickMove, tttBoard, tttSeat, type TttBoard, type TttSeat };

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
export const playTtt = playTttContract.execute(function* (_input, ctx) {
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
