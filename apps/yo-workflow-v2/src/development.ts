import { resolve } from "node:path";
import { lua } from "@sweatpan.ts/codemode/node";
import { createTrips as createServerTrips } from "./server.ts";

export function createTrips(database: string, simulation?: { tickets: string[] }) {
  const project = resolve(import.meta.dirname, "../tsconfig.json");
  return createServerTrips(database, simulation, lua({ project }));
}
