import { defineToolUI } from "@sweatpan.tsx/chat";
import { Button } from "@astryxdesign/core/Button";
import { HStack } from "@astryxdesign/core/HStack";
import { VStack } from "@astryxdesign/core/VStack";
import { Text } from "@astryxdesign/core/Text";
import { pickCardContract, type PlayingCard } from "./contracts.ts";

function CardHand({
  prompt,
  cards,
  selected,
  isDisabled,
  onRespond,
}: {
  readonly prompt: string;
  readonly cards: readonly PlayingCard[];
  readonly selected?: PlayingCard;
  readonly isDisabled?: boolean;
  readonly onRespond?: (card: PlayingCard) => void;
}) {
  return (
    <VStack gap={3}>
      <Text>{prompt}</Text>
      <HStack gap={2} wrap="wrap">
        {cards.map((card) => (
          <Button
            key={card.display}
            label={card.display}
            size="lg"
            variant={selected?.display === card.display ? "primary" : "secondary"}
            isDisabled={isDisabled || !onRespond}
            onClick={() => onRespond?.(card)}
          />
        ))}
      </HStack>
      {selected && <Text color="secondary">You picked: {selected.display}</Text>}
    </VStack>
  );
}

export const cardUI = defineToolUI(pickCardContract, {
  copy: {
    label: "Pick card",
    working: "Drawing cards…",
    waiting: "Choose a card above to continue.",
    completed: "Selection recorded",
  },
  interactions: { chooseCard: CardHand },
  summary: {
    chooseCard: (props) =>
      props.phase === "sending" || props.phase === "unconfirmed" || props.phase === "replied" ? (
        <CardHand prompt={props.input.prompt} cards={props.input.cards} selected={props.value} />
      ) : null,
  },
  result: ({ value }) => <Text>{value.card.display}</Text>,
});
