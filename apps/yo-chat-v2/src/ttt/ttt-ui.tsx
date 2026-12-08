import * as stylex from "@stylexjs/stylex";
import { defineToolUI } from "@sweatpan.tsx/chat";
import { Button } from "@astryxdesign/core/Button";
import { Grid } from "@astryxdesign/core/Grid";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/VStack";
import { playTttContract, type TttBoard, type TttSeat } from "./contracts.ts";

const styles = stylex.create({ square: { aspectRatio: "1 / 1", minWidth: 0 } });

function BoardGrid({
  board,
  heading,
  onSelect,
}: {
  readonly board: TttBoard;
  readonly heading: string;
  readonly onSelect?: (position: number) => void;
}) {
  return (
    <VStack gap={3}>
      <Text weight="semibold">{heading}</Text>
      <Grid columns={3} gap={2} width="100%" maxWidth="calc(var(--spacing-10) * 8)">
        {board.map((square, position) => (
          <Button
            key={position}
            label={`Square ${position}${square ? `: ${square}` : ""}`}
            size="lg"
            variant="secondary"
            xstyle={styles.square}
            isDisabled={!onSelect || square !== null}
            onClick={() => onSelect?.(position)}
          >
            {square ?? "·"}
          </Button>
        ))}
      </Grid>
    </VStack>
  );
}

function ActiveBoard({
  board,
  seat,
  isDisabled,
  onRespond,
}: {
  readonly board: TttBoard;
  readonly seat: TttSeat;
  readonly isDisabled?: boolean;
  readonly onRespond: (move: { readonly position: number }) => void;
}) {
  return (
    <BoardGrid
      board={board}
      heading={`${seat} to move`}
      onSelect={isDisabled ? undefined : (position) => onRespond({ position })}
    />
  );
}

export const tttUI = defineToolUI(playTttContract, {
  copy: {
    label: "Tic-tac-toe",
    working: "Starting a game…",
    waiting: "Choose a square above. Both players take turns on this board.",
    completed: "Game complete",
  },
  interactions: { pickMove: ActiveBoard },
  summary: {
    pickMove: (props) =>
      props.phase === "sending" || props.phase === "unconfirmed" || props.phase === "replied" ? (
        <Text color="secondary">
          {props.input.seat} chose square {props.value.position}.
        </Text>
      ) : null,
  },
  result: ({ value: { board, winner } }) => (
    <BoardGrid board={board} heading={winner ? `${winner} wins!` : "Draw!"} />
  ),
});
