import type { InvocationProgram } from "./contracts/host.ts";
import { isAuthoredTool } from "./define-tool.ts";

/** An alias is not another grant or another route. */
export function directTools(tool: InvocationProgram) {
  return new Set(Object.values(tool.capabilities).filter(isAuthoredTool));
}

/** Index identities before descent. Project exposure-local reachability from the
 * cached edges, never from the union of all the application's capabilities. */
export function indexInvocationTools(roots: readonly InvocationProgram[]) {
  const tools = new Map<string, InvocationProgram>();
  const edges = new Map<InvocationProgram, ReadonlySet<InvocationProgram>>();
  function visit(tool: InvocationProgram) {
    const previous = tools.get(tool.id);
    if (previous) {
      if (previous !== tool) {
        throw new Error(`Conflicting authored tool: ${tool.id}`);
      }
      return;
    }
    tools.set(tool.id, tool);
    const children = directTools(tool);
    edges.set(tool, children);
    for (const child of children) {
      visit(child);
    }
  }
  for (const root of roots) {
    visit(root);
  }
  function reachable(root: InvocationProgram) {
    const found = new Set([root]);
    for (const tool of found) {
      for (const child of edges.get(tool) ?? []) {
        found.add(child);
      }
    }
    return found;
  }
  return { tools, reachable };
}

/** Declaration discovery only. Membership never proves persisted child ownership. */
export function collectInvocationTools(
  root: InvocationProgram,
): ReadonlyMap<string, InvocationProgram> {
  return indexInvocationTools([root]).tools;
}
