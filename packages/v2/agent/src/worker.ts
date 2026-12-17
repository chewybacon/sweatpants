import { createRuntime, type EffectionYield } from "@sweatpan.ts/runtime-effection";
import { serveNodeGuestWorker } from "@sweatpan.ts/execution-worker/node";
import { createPlacedToolGuest } from "@sweatpan.ts/tools/internal";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import { defineChatAppProgram } from "./chat-program.ts";
import type { AgentTool, ChatGuestInput, ChatWorkerConfig } from "./contracts.ts";
import type { BoundTool } from "./types.ts";
import { collectAuthoredTools } from "./tool-catalog.ts";

export type { ChatWorkerConfig } from "./contracts.ts";

/** Serve the same pinned root and tool inventory as the host. The host sends
 * normalized inputs, never functions or storage. No provider is acquired here. */
export function serveChatWorker(config: ChatWorkerConfig): Promise<void> {
  const runtime = createRuntime();
  const root = defineChatAppProgram(config.id);
  const tools = collectAuthoredTools(config.tools, root.id);
  return serveNodeGuestWorker<unknown, CapabilityRequest, EffectionYield>(
    runtime,
    function* ({ program, input }) {
      if (program === root.id) {
        return {
          program: root.id,
          *acquire() {
            return root.guest(input as ChatGuestInput);
          },
        };
      }
      const tool = tools.get(program);
      if (!tool) {
        throw new Error("Unknown worker program: " + program);
      }
      return {
        program: tool.id,
        *acquire() {
          // Only authored definitions from this worker's trusted catalog are executable.
          return createPlacedToolGuest(tool as AgentTool as BoundTool, input);
        },
      };
    },
  );
}
