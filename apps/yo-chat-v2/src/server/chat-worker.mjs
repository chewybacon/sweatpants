import { serveChatWorker } from "@sweatpan.ts/agent/worker";
import { plainChat } from "./plain-chat.ts";

await serveChatWorker(plainChat);
