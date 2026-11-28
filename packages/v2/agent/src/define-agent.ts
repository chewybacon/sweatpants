import { matchesRequest } from "./matches-request.ts";
import { z } from "zod";
import {
  createChatToolBinding,
  type ChatProgram,
  type ChatRecoveryFactory,
} from "@sweatpan.ts/chat-host";
import { createRecovery } from "@sweatpan.ts/durable";
import { childHostingResult, type EffectCapabilities, type Hosting } from "@sweatpan.ts/hosting";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { OwnedJournal } from "@sweatpan.ts/durable";
import type { Operation } from "@standard-durability/core";
import { createToolSession, installToolRouting, isAuthoredTool } from "@sweatpan.ts/tools";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { AgentDefinition, AgentRun, AgentToolEntry } from "./contracts.ts";
import { collectAuthoredTools } from "./tool-catalog.ts";
import type { BoundTool } from "./types.ts";

function directAuthoredChildren(tool: BoundTool): readonly BoundTool[] {
  const seen = new Set<BoundTool>();
  const children: BoundTool[] = [];
  for (const effect of Object.values(tool.capabilities)) {
    if (isAuthoredTool(effect)) {
      const child = effect as BoundTool;
      if (!seen.has(child)) {
        seen.add(child);
        children.push(child);
      }
    }
  }
  return children;
}

/** Select authored tools once. Neither selection nor binding starts an execution. */
export function defineAgent({
  tools,
}: {
  readonly tools: readonly AgentToolEntry[];
}): AgentDefinition {
  const names = new Set<string>();
  const ids = new Set<string>();
  const catalog = tools.map((entry) => {
    const tool = ("tool" in entry ? entry.tool : entry) as BoundTool;
    const name = "tool" in entry ? entry.name : tool.id;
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

  return Object.freeze({
    bind<R, Y>(
      runtime: Runtime<Y>,
      program: ChatProgram<R>,
      { installEffects, ...run }: AgentRun<R, Y>,
    ) {
      const recovery: ChatRecoveryFactory<Y> = (options) =>
        createRecovery(runtime.composition, options);
      const defaults = { recovery, matches: matchesRequest, placement: run.placement };

      function* configureToolHost(
        tool: BoundTool,
        host: Hosting<unknown, CapabilityRequest, unknown, string, Y>,
        journal: OwnedJournal<unknown, CapabilityRequest, unknown, string, unknown, Y>,
        effects: EffectCapabilities<Y>,
      ): Operation<void, Y> {
        for (const child of directAuthoredChildren(tool)) {
          yield* installToolRouting(runtime, host, journal, {
            tool: child,
            *run(owned) {
              const session = createToolSession(runtime, child, {
                journal: owned.journal,
                child: owned.link,
                ...defaults,
                *configure(context) {
                  yield* configureToolHost(child, context.host, context.journal, context.effects);
                },
              });
              return childHostingResult(yield* session.run());
            },
          });
        }
        if (installEffects) {
          yield* installEffects(effects);
        }
      }

      return program.bind(runtime, {
        ...run,
        ...defaults,
        descendantInteractionContracts,
        tools: catalog.map(({ tool, definition }) =>
          // Keep the schema, body and grant declarations together across catalog
          // erasure. The existing binding owns admission before body acquisition.
          createChatToolBinding(runtime, tool, {
            definition,
            ...defaults,
            *configure({ effects, host, journal }) {
              yield* configureToolHost(tool, host, journal, effects);
            },
          }),
        ),
      });
    },
  });
}
