// pnpm --filter @sweatpan.ts/acceptance play:ttt game-1 human human
import { createInterface } from "node:readline/promises";
import { createLocalHost } from "./local.ts";
import { referee, sampledPlayer } from "./game.ts";

const [id = "my-first-game", x = "human", o = "human"] = process.argv.slice(2);
const app = createLocalHost({ database: process.env.LINEUP_DB ?? "tic-tac-toe.sqlite" });
const terminal = createInterface({ input: process.stdin, output: process.stdout });
try {
  const players = {
    opus: app.host(sampledPlayer, {
      id: "player-opus",
      model: process.env.OPUS_MODEL ?? "anthropic/claude-opus-4-7",
    }),
    sol: app.host(sampledPlayer, {
      id: "player-sol",
      model: process.env.SOL_MODEL ?? "openai/gpt-6.1-sol",
    }),
    human: null,
  };
  if (
    !(x === "opus" || x === "sol" || x === "human") ||
    !(o === "opus" || o === "sol" || o === "human")
  ) {
    throw new Error("Choose human, opus, or sol for each seat");
  }
  const game = app
    .program(referee)
    .onElicit("pickMove", { X: players[x], O: players[o] }, (turn) => turn.seat);
  const lines = terminal[Symbol.asyncIterator]();
  while (true) {
    const next = await game.run(id, {});
    const board = next.state === "completed" ? next.value.board : next.input.board;
    console.log(
      [0, 3, 6]
        .map((row) =>
          board
            .slice(row, row + 3)
            .map((cell, i) => cell ?? row + i)
            .join(" | "),
        )
        .join("\n"),
    );
    if (next.state === "completed") {
      console.log(`Result: ${next.value.winner}`);
      break;
    }
    console.log(`${next.input.seat}: pick a square (${next.input.legalPositions.join(", ")})`);
    const line = await lines.next();
    if (line.done) {
      break;
    }
    const position = Number(line.value.trim());
    if (line.value.trim() !== "" && next.input.legalPositions.includes(position)) {
      await next.respond({ position });
    }
  }
} finally {
  terminal.close();
  app.close();
}
