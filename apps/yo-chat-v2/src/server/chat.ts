import { configureFramework, createNodeChatApp, resolveWorkerEntry } from "@sweatpan.ts/agent/node";
import { plainChat } from "./plain-chat.ts";
import { cardChatConfig } from "./card-chat-program.ts";
import { flightChatConfig } from "./flight-chat-program.ts";
import { installCardDeck } from "./card-capabilities.ts";
import { createFlightEffects } from "./flight-chat-setup.ts";

const database = process.env.YO_CHAT_DATABASE ?? "data/yo-chat-v2.sqlite";
const framework = configureFramework({ database });
const model = `${process.env.CHAT_PROVIDER ?? "openai"}/${process.env.CHAT_MODEL ?? "gpt-6.1-sol"}`;

export const chatApp = createNodeChatApp(framework, {
  ...plainChat,
  model,
  worker: resolveWorkerEntry(import.meta.url, "#chat-worker"),
});
export const cardChatApp = createNodeChatApp(framework, {
  ...cardChatConfig,
  model,
  effects: installCardDeck,
});
export const flightChatApp = createNodeChatApp(framework, {
  ...flightChatConfig,
  model,
  effects: createFlightEffects(),
});

// This server process owns chat advancement: a turn keeps running after its reader
// disconnects. Replacing the module (HMR) shuts the old apps down physically; that
// joins their turns without durably cancelling them. Accepted work stays recorded.
import.meta.hot?.dispose(async () => {
  await Promise.all([chatApp.close(), cardChatApp.close(), flightChatApp.close()]);
});

export const chatHandlers = chatApp.handlers;
export const cardChatHandlers = cardChatApp.handlers;
export const flightChatHandlers = flightChatApp.handlers;
