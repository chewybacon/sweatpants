import { ChatDemoPage } from "./ChatDemoPage.tsx";
import { playTtt } from "../tools/play-ttt.ts";
import { tttUI, TttResult } from "../ttt/ttt-ui.tsx";
import type { HttpChatEnvironment } from "@sweatpan.ts/chat-client";
const config = { endpoint: "/api/chat", tools: [playTtt] };
const plugins = [tttUI];

export function Chat({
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
      renderResult={(value) => <TttResult value={value} />}
      plugins={plugins}
      title="Chat"
      subtitle="Start a conversation or return to an earlier thread."
      emptyTitle="What would you like to explore?"
      emptyDescription="Ask a question below."
      placeholder="Message the assistant…"
      toolLabel="Tic-tac-toe"
      workingLabel="Starting a game…"
      waitingLabel="Choose a square above. Both players take turns on this board."
      completedLabel="Game complete"
      suggestions={[
        { label: "Explain React hooks", prompt: "Explain React hooks" },
        { label: "Play tic-tac-toe", prompt: "Let’s play tic-tac-toe" },
      ]}
    />
  );
}
