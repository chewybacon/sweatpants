import { createNodeChatApp, resolveWorkerEntry } from "@sweatpan.ts/agent/node";
import { plainChat } from "./plain-chat.ts";
import { cardChatConfig } from "./card-chat-program.ts";
import { flightChatConfig } from "./flight-chat-program.ts";
import { installCardDeck } from "./card-capabilities.ts";
import { createFlightEffects } from "./flight-chat-setup.ts";

const database = process.env.YO_CHAT_DATABASE ?? "data/yo-chat-v2.sqlite";
const model = `${process.env.CHAT_PROVIDER ?? "openai"}/${process.env.CHAT_MODEL ?? "gpt-6.1-sol"}`;

export const chatApp = createNodeChatApp({
  ...plainChat,
  database,
  model,
  worker: resolveWorkerEntry(import.meta.url, "#chat-worker"),
});
export const cardChatApp = createNodeChatApp({
  ...cardChatConfig,
  database,
  model,
  effects: installCardDeck,
});
export const flightChatApp = createNodeChatApp({
  ...flightChatConfig,
  database,
  model,
  effects: createFlightEffects(),
});

export const chatHandlers = chatApp.handlers;
export const cardChatHandlers = cardChatApp.handlers;
export const flightChatHandlers = flightChatApp.handlers;
