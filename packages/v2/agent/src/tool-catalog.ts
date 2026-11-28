import { isAuthoredTool } from "@sweatpan.ts/tools";
import type { AgentToolEntry } from "./contracts.ts";
import type { BoundTool } from "./types.ts";

/** Collect every reachable authored tool (roots and arbitrary-depth descendants).
 * Rejects distinct definitions that claim the same tool ID. */
export function collectAuthoredTools(
  entries: readonly AgentToolEntry[],
  reservedId?: string,
): ReadonlyMap<string, BoundTool> {
  const byId = new Map<string, BoundTool>();
  function visit(tool: BoundTool) {
    if (reservedId !== undefined && tool.id === reservedId) {
      throw new Error(`Conflicting authored tool: ${tool.id}`);
    }
    const existing = byId.get(tool.id);
    if (existing) {
      if (existing !== tool) {
        throw new Error(`Conflicting authored tool: ${tool.id}`);
      }
      return;
    }
    byId.set(tool.id, tool);
    for (const effect of Object.values(tool.capabilities)) {
      if (isAuthoredTool(effect)) {
        visit(effect as BoundTool);
      }
    }
  }
  for (const entry of entries) {
    visit(("tool" in entry ? entry.tool : entry) as BoundTool);
  }
  return byId;
}
