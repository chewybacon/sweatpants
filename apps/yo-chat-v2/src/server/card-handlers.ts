import type { DatabaseSync } from "node:sqlite";
import type { Runtime } from "@sweatpan.ts/runtime";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { createToolHost } from "@sweatpan.ts/tools";
import { createStandaloneHandlers } from "../standalone/server.ts";
import { installCardDeck } from "./card-capabilities.ts";
import { pickCard } from "../tools/pick-card.ts";

/** Composition site: storage and effects configure the host; the example owns HTTP. */
export function createCardHandlers<Y>(runtime: Runtime<Y>, openDatabase: () => DatabaseSync) {
  const host = createToolHost(runtime, {
    name: "cards",
    storage: sqliteToolStorage(runtime, openDatabase),
    configure: installCardDeck,
  });
  return createStandaloneHandlers(runtime, host, pickCard);
}
