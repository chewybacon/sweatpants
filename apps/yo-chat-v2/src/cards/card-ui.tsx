import { definePlugin } from "@sweatpan.tsx/chat";
import { Button } from "@astryxdesign/core/Button";
import { HStack } from "@astryxdesign/core/HStack";
import { VStack } from "@astryxdesign/core/VStack";
import { Text } from "@astryxdesign/core/Text";
import { pickCardContract, type PlayingCard } from "./contracts.ts";

function CardHand({
  prompt,
  cards,
  selected,
  onRespond,
}: {
  readonly prompt: string;
  readonly cards: readonly PlayingCard[];
  readonly selected?: PlayingCard;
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
            isDisabled={!onRespond}
            onClick={() => onRespond?.(card)}
          />
        ))}
      </HStack>
      {selected && <Text color="secondary">You picked: {selected.display}</Text>}
    </VStack>
  );
}

export const cardUI = definePlugin(pickCardContract)
  .copy({
    label: "Pick card",
    working: "Drawing cards…",
    waiting: "Choose a card above to continue.",
    completed: "Selection recorded",
  })
  .elicit({ chooseCard: CardHand })
  .selection({
    chooseCard: ({ input, value }) => (
      <CardHand prompt={input.prompt} cards={input.cards} selected={value} />
    ),
  })
  .result(({ value }) => <Text>{value.card.display}</Text>);
