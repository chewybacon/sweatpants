import * as stylex from "@stylexjs/stylex";
import { defineToolUI } from "@sweatpan.tsx/chat";
import { Button } from "@astryxdesign/core/Button";
import { Grid } from "@astryxdesign/core/Grid";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/VStack";
import { playTtt, tttResult } from "../tools/play-ttt.ts";

const styles = stylex.create({ square: { aspectRatio: "1 / 1", minWidth: 0 } });

export const tttUI = defineToolUI(playTtt, {
  pickMove: ({ input, respond, disabled, submitted, outcome }) => {
    const selected = outcome?.ok ? outcome.value : submitted?.ok ? submitted.value : undefined;
    if (selected) {
      return (
        <Text color="secondary">
          {input.seat} chose square {selected.position}.
        </Text>
      );
    }
    return (
      <VStack gap={3}>
        <Text weight="semibold">{input.seat} to move</Text>
        <Grid columns={3} gap={2} width="100%" maxWidth="calc(var(--spacing-10) * 8)">
          {input.board.map((square, position) => (
            <Button
              key={position}
              label={`Square ${position}${square ? `: ${square}` : ""}`}
              size="lg"
              variant="secondary"
              xstyle={styles.square}
              isDisabled={disabled || square !== null}
              onClick={() => void respond({ position })}
            >
              {square ?? "·"}
            </Button>
          ))}
        </Grid>
      </VStack>
    );
  },
});

/** Completed boards are rendered from the raw tool result, including after reopening. */
export function TttResult({ value }: { value: unknown }) {
  const { board, winner } = tttResult.parse(value);
  return (
    <VStack gap={3}>
      <Text weight="semibold">{winner ? `${winner} wins!` : "Draw!"}</Text>
      <Grid columns={3} gap={2} width="100%" maxWidth="calc(var(--spacing-10) * 8)">
        {board.map((square, position) => (
          <Button
            key={position}
            label={`Square ${position}${square ? `: ${square}` : ""}`}
            size="lg"
            variant="secondary"
            xstyle={styles.square}
            isDisabled
          >
            {square ?? "·"}
          </Button>
        ))}
      </Grid>
    </VStack>
  );
}
