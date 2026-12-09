import { createElement, Fragment, useMemo, type ComponentType, type ReactNode } from "react";
import type { ToolPart } from "@sweatpan.ts/chat-client";
import type {
  ToolUI,
  ToolUIError,
  ToolUIRenderProps,
  ToolViewFallback,
  ToolViewProps,
} from "./contracts.ts";
import { InteractionSlot } from "./interaction-slot.ts";
import { useStandardValidation } from "./standard-validation.ts";
import { TOOL_UI } from "./types.ts";

interface ToolRegistry {
  readonly byProgram: ReadonlyMap<string, ToolUI>;
  /** Model-facing names; ambiguous names map to undefined rather than guessing. */
  readonly byName: ReadonlyMap<string, ToolUI | undefined>;
}

function createRegistry(tools: readonly ToolUI[]): ToolRegistry {
  const byProgram = new Map<string, ToolUI>();
  const byName = new Map<string, ToolUI | undefined>();
  for (const tool of tools) {
    const existing = byProgram.get(tool.program);
    if (existing && existing !== tool) {
      throw new Error(`Duplicate tool UI registration: ${tool.program}`);
    }
    byProgram.set(tool.program, tool);
    const name = tool[TOOL_UI].name;
    if (name !== undefined) {
      const named = byName.get(name);
      byName.set(name, byName.has(name) && named !== tool ? undefined : tool);
    }
  }
  return { byProgram, byName };
}

/** Admitted parts match by durable program; pre-admission parts match by model-facing name. */
function lookup(registry: ToolRegistry, part: ToolPart): ToolUI | undefined {
  return part.program !== undefined
    ? registry.byProgram.get(part.program)
    : registry.byName.get(part.name);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function defaultFallback(info: ToolViewFallback): ReactNode {
  switch (info.kind) {
    case "unregistered-tool":
      return createElement(
        "p",
        { role: "status" },
        `No UI registered for ${info.interaction.program}`,
      );
    case "unregistered-interaction":
      return createElement(
        "p",
        { role: "status" },
        `No UI registered for ${info.interaction.program}/${info.interaction.effect}`,
      );
    case "error":
      return createElement(
        "p",
        { role: "alert" },
        `UI error in ${info.interaction.program}/${info.interaction.effect}: ${message(info.error)}`,
      );
    case "invalid-result":
      return createElement(
        "p",
        { role: "alert" },
        `Invalid result for ${info.part.program ?? info.part.name}`,
      );
  }
}

function reportError(failure: ToolUIError) {
  console.error(
    `Tool UI failed for ${failure.program}/${failure.effect} (${failure.interaction}):`,
    failure.error,
  );
}

interface ToolNodeProps {
  readonly part: ToolPart;
  readonly registry: ToolRegistry;
  readonly nested: boolean;
  readonly renderTool: ComponentType<ToolUIRenderProps> | undefined;
  readonly fallback: (info: ToolViewFallback) => ReactNode;
  readonly onError: (failure: ToolUIError) => void;
}

function ToolNode({
  part,
  registry,
  nested,
  renderTool,
  fallback,
  onError,
}: ToolNodeProps): ReactNode {
  const internals = lookup(registry, part)?.[TOOL_UI];
  const completed = part.state === "completed" ? part : undefined;
  const validation = useStandardValidation(
    completed && internals ? internals.resultSchema : undefined,
    completed?.result,
  );
  const children: ReactNode[] = part.parts.map((child) =>
    child.type === "interaction"
      ? createElement(InteractionSlot, {
          key: child.interaction.id,
          interaction: child.interaction,
          tool: registry.byProgram.get(child.interaction.program),
          fallback,
          onError,
        })
      : createElement(ToolNode, {
          key: child.id,
          part: child,
          registry,
          nested: true,
          renderTool,
          fallback,
          onError,
        }),
  );
  let result: ReactNode = null;
  if (completed && internals) {
    if (validation.status === "invalid") {
      result = fallback({ kind: "invalid-result", part: completed });
    } else if (internals.result && validation.status === "valid") {
      result = createElement(internals.result, { value: validation.value, part: completed });
    }
  }
  const props: ToolUIRenderProps = {
    part,
    nested,
    copy: internals?.copy,
    children,
    result,
    value: completed && internals && validation.status === "valid" ? validation.value : undefined,
  };
  if (internals?.render) {
    return createElement(internals.render, props);
  }
  if (renderTool) {
    return createElement(renderTool, props);
  }
  return createElement(Fragment, null, children, result);
}

/** Render one folded tool part with its ordered nested interactions, child tools and result.
 * Needs no provider: `tools` is indexed once by program and model-facing name and passed down
 * to nested parts. A tool-level `render` frames its part; otherwise `renderTool`, otherwise the
 * children and result render unframed. `result` is null unless the part completed and its tool
 * registered `result`. */
export function ToolView({
  part,
  tools,
  nested = false,
  renderTool,
  fallback,
  onError,
}: ToolViewProps): ReactNode {
  const registry = useMemo(() => createRegistry(tools), [tools]);
  return createElement(ToolNode, {
    part,
    registry,
    nested,
    renderTool,
    fallback: fallback ?? defaultFallback,
    onError: onError ?? reportError,
  });
}
