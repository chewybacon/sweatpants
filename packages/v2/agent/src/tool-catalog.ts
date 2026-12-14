import { indexInvocationTools } from "@sweatpan.ts/tools/internal";
import type { AgentTool } from "./contracts.ts";

/** Worker and chat retain the original Zod definitions from their selected catalog. */
export function collectAuthoredTools(entries: readonly AgentTool[], reservedId?: string) {
  const { tools } = indexInvocationTools(entries);
  if (reservedId !== undefined && tools.has(reservedId)) {
    throw new Error(`Conflicting authored tool: ${reservedId}`);
  }
  return tools;
}
