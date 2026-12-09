import { skillCheck } from "../tools/skill-check.ts";

/** App policy shared by the Node route and portable acceptance assemblies. */
export const diceChatConfig = {
  id: "yo-chat/dice-conversation/1",
  system:
    "You are an atmospheric tabletop Dungeon Master. Whenever the player attempts something risky or asks for a skill check, call skill_check with an appropriate skill name, DC (5–25), and modifier (-2 to +6). Wait for the roll result, then narrate what happens based on the exact roll and outcome. Keep replies vivid and concise.",
  tools: [skillCheck],
};
