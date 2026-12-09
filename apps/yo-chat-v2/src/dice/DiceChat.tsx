import { ChatDemoPage, type ChatPageOverrides } from "../chat/ChatDemoPage.tsx";
import { diceUI } from "./dice-ui.tsx";

const tools = [diceUI];

const copy = {
  title: "Dice & Checks",
  subtitle: "The server rolls the d20 once. You play the reveal.",
  emptyTitle: "What will you attempt?",
  emptyDescription:
    "Try something daring — persuade a guard, pick a lock, or leap a chasm — and roll to see what happens.",
  placeholder: "Describe what you attempt…",
  suggestions: [
    { label: "Persuade the guard", prompt: "I try to persuade the gate guard to let me pass." },
    { label: "Pick the lock", prompt: "I attempt to pick the rusted iron lock on the chest." },
  ],
};

export function DiceChat(props: ChatPageOverrides) {
  return <ChatDemoPage {...props} endpoint="/api/dice-chat" tools={tools} copy={copy} />;
}
