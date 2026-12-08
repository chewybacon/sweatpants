import { ChatDemoPage, type ChatPageOverrides } from "./ChatDemoPage.tsx";
import { tttUI } from "../ttt/ttt-ui.tsx";

const tools = [tttUI];

const copy = {
  title: "Chat",
  subtitle: "Start a conversation or return to an earlier thread.",
  emptyTitle: "What would you like to explore?",
  emptyDescription: "Ask a question below.",
  suggestions: [
    { label: "Explain React hooks", prompt: "Explain React hooks" },
    { label: "Play tic-tac-toe", prompt: "Let’s play tic-tac-toe" },
  ],
};

export function Chat(props: ChatPageOverrides) {
  return <ChatDemoPage {...props} endpoint="/api/chat" tools={tools} copy={copy} />;
}
