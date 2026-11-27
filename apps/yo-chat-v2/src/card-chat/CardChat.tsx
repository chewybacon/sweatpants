import { Text } from "@astryxdesign/core/Text";
import { cardResult } from "../cards/contracts.ts";
import { pickCard } from "../tools/pick-card.ts";
import type { HttpChatEnvironment } from "@sweatpan.ts/chat-client";
import { ChatDemoPage } from "../chat/ChatDemoPage.tsx";
import { cardUI } from "../cards/card-ui.tsx";

const config = { endpoint: "/api/card-chat", tools: [pickCard] };
const plugins = [cardUI];
export function CardChat({
  fetch,
  environment,
}: {
  fetch?: typeof globalThis.fetch;
  environment?: HttpChatEnvironment;
}) {
  return (
    <ChatDemoPage
      fetch={fetch}
      config={config}
      environment={environment}
      renderResult={(value) => <Text>{cardResult.parse(value).card.display}</Text>}
      plugins={plugins}
      title="Card Picker"
      subtitle="A conversation with a little magic in the middle."
      emptyTitle="What will you draw?"
      emptyDescription="Ask for a few cards, choose your favorite, and keep the conversation going."
      placeholder="Ask me to pick a card…"
      waitingLabel="Choose a card above to continue."
      toolLabel="Pick card"
      workingLabel="Drawing cards…"
      completedLabel="Selection recorded"
      suggestions={[
        { label: "Pick a card", prompt: "Pick a card for me" },
        { label: "Card game", prompt: "I want to play a card game" },
      ]}
    />
  );
}
