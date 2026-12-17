import { matchesRequest } from "./matches-request.ts";
import { z } from "zod";
import { createChatToolBinding } from "./chat-tool-binding.ts";
import { createRecovery } from "@sweatpan.ts/durable";
import { createToolRunner } from "@sweatpan.ts/tools/internal";
import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  AgentDefinition,
  AgentRun,
  AgentTool,
  ChatProgram,
  ChatRecoveryFactory,
} from "./contracts.ts";
import { collectAuthoredTools } from "./tool-catalog.ts";
import type { BoundTool } from "./types.ts";

/** Select authored tools once. Neither selection nor binding starts an execution. */
export function defineAgent({ tools }: { readonly tools: readonly AgentTool[] }): AgentDefinition {
  return createAgentCatalog(tools).agent;
}

export function createAgentCatalog(tools: readonly AgentTool[]) {
  const names = new Set<string>();
  const ids = new Set<string>();
  const catalog = tools.map((entry) => {
    const tool = entry as BoundTool;
    const name = tool.name ?? tool.id;
    if (!name.trim()) {
      throw new Error("Empty model tool name");
    }
    if (names.has(name)) {
      throw new Error(`Duplicate model tool name: ${name}`);
    }
    if (ids.has(tool.id)) {
      throw new Error(`Duplicate tool ID: ${tool.id}`);
    }
    names.add(name);
    ids.add(tool.id);
    const parameters = z
      .record(z.string(), z.json())
      .parse(z.toJSONSchema(tool.context, { io: "input" }));
    return {
      tool,
      definition: { name, description: tool.description ?? null, parameters },
    };
  });
  const allTools = collectAuthoredTools(tools);
  const descendantInteractionContracts = [...allTools.values()].filter((tool) => !ids.has(tool.id));

  const agent: AgentDefinition = Object.freeze({
    bind<R, Y>(
      runtime: Runtime<Y>,
      program: ChatProgram<R>,
      { installEffects, sample, decide, routing, simulation, ...run }: AgentRun<R, Y>,
    ) {
      const recovery: ChatRecoveryFactory<Y> = (options) =>
        createRecovery(runtime.composition, options);
      const defaults = { recovery, matches: matchesRequest, placement: run.placement };

      const runTool = createToolRunner(runtime, {
        ...defaults,
        routing,
        simulation,
        sample,
        decide,
        *configure({ effects }) {
          if (installEffects) {
            yield* installEffects(effects);
          }
        },
      });

      return program.bind(runtime, {
        ...run,
        ...defaults,
        descendantInteractionContracts,
        tools: catalog.map(({ tool, definition }) =>
          // Keep the schema, body and grant declarations together across catalog
          // erasure. The existing binding owns admission before body acquisition.
          createChatToolBinding(
            runtime,
            tool,
            {
              definition,
              ...defaults,
            },
            runTool,
          ),
        ),
      });
    },
  });
  return { agent, contracts: [...allTools.values()] };
}
