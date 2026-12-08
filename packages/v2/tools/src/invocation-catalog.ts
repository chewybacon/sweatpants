import type { InvocationProgram } from "./contracts/host.ts";
import { isAuthoredTool } from "./define-tool.ts";

/** Declaration discovery only. Membership never proves persisted child ownership. */
export function collectInvocationTools(
  root: InvocationProgram,
): ReadonlyMap<string, InvocationProgram> {
  const tools = new Map<string, InvocationProgram>();
  function visit(tool: InvocationProgram) {
    const previous = tools.get(tool.id);
    if (previous) {
      if (previous !== tool) {
        throw new Error(`Conflicting authored tool: ${tool.id}`);
      }
      return;
    }
    tools.set(tool.id, tool);
    for (const capability of Object.values(tool.capabilities)) {
      if (isAuthoredTool(capability)) {
        visit(capability);
      }
    }
  }
  visit(root);
  return tools;
}
