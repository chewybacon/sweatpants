import { playTtt } from "../tools/play-ttt.ts";

/** Shared config for the Node route and portable acceptance assemblies. */
export const plainChat = {
  id: "yo-chat/conversation/1",
  system:
    "You are a helpful assistant. Use Markdown when it helps explain your answer. Use play_ttt when the user wants to play tic-tac-toe; both players choose their own moves on the board.",
  tools: [playTtt],
};
