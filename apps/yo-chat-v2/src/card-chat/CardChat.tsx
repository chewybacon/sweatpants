import { ChatDemoPage, type ChatPageOverrides } from "../chat/ChatDemoPage.tsx";
import { cardUI } from "../cards/card-ui.tsx";

const tools = [cardUI];

const copy = {
  title: "Card Picker",
  subtitle: "A conversation with a little magic in the middle.",
  emptyTitle: "What will you draw?",
  emptyDescription: "Ask for a few cards, choose your favorite, and keep the conversation going.",
  placeholder: "Ask me to pick a card…",
  suggestions: [
    { label: "Pick a card", prompt: "Pick a card for me" },
    { label: "Card game", prompt: "I want to play a card game" },
  ],
};

export function CardChat(props: ChatPageOverrides) {
  return <ChatDemoPage {...props} endpoint="/api/card-chat" tools={tools} copy={copy} />;
}
