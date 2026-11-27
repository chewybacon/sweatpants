import { pickCard } from "../tools/pick-card.ts";

/** App policy shared by the Node route and portable acceptance assemblies. */
export const cardChatConfig = {
  id: "yo-chat/card-conversation/2",
  system:
    "You are a friendly card-game assistant. Use pick_card whenever the user wants to pick or draw cards; never choose on their behalf. After their choice, acknowledge the specific card. Remember earlier selections. Keep replies concise.",
  tools: [{ tool: pickCard, name: "pick_card" }],
};
