import type { Outcome } from "@standard-durability/core";
import {
  createMcpHandler,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type InputRequiredResult,
  type McpHandlerRequestOptions,
  type ServerContext,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import type { InvocationProgram, InvocationStep } from "@sweatpan.ts/tools";
import { inspectInvocation, indexInvocationTools } from "@sweatpan.ts/tools/internal";
import type { McpApp, McpAppOptions, McpEnvironment, McpElicitation } from "./contracts.ts";
import { projectForm, readForm, toJsonSchema } from "./forms.ts";
import type { McpForm, McpPendingInteraction, McpRequestState } from "./types.ts";

interface Exposure {
  readonly name: string;
  readonly tool: InvocationProgram;
  readonly inputSchema: StandardSchemaWithJSON;
  /** Elicitation forms keyed by `(programId, key)` across the root and declared children. */
  readonly elicits: ReadonlyMap<string, ReadonlyMap<string, McpForm>>;
}

function defaultMessage({ key, context }: McpElicitation) {
  return `${key}\n${JSON.stringify(context, null, 2)}`;
}

function invalid(message: string): never {
  throw new ProtocolError(ProtocolErrorCode.InvalidParams, message);
}

/**
 * Advertise the authored JSON shape and validate with the authored schema, but pass the
 * caller's original arguments on: tool admission validates and normalizes them durably.
 */
function argumentsSchema(tool: InvocationProgram): StandardSchemaWithJSON {
  const json = toJsonSchema(tool.context);
  if (json.type !== "object") {
    throw new Error(`MCP tool ${tool.id} parameters must be an object schema`);
  }
  return {
    "~standard": {
      version: 1,
      vendor: "sweatpan.ts",
      async validate(value) {
        const result = await tool.context["~standard"].validate(value);
        return result.issues ? { issues: result.issues } : { value };
      },
      jsonSchema: { input: () => json, output: () => json },
    },
  };
}

function collectExposureElicits(
  reachable: ReadonlySet<InvocationProgram>,
): ReadonlyMap<string, ReadonlyMap<string, McpForm>> {
  const byProgram = new Map<string, ReadonlyMap<string, McpForm>>();
  for (const program of reachable) {
    const forms = new Map<string, McpForm>();
    for (const [key, effect] of Object.entries(program.elicits)) {
      forms.set(key, projectForm(`${program.id}.${key}`, effect));
    }
    byProgram.set(program.id, forms);
  }
  return byProgram;
}

function resolveForm(exposure: Exposure, program: string, key: string): McpForm | undefined {
  return exposure.elicits.get(program)?.get(key);
}

/**
 * Expose executable tools over MCP. Elicitation uses the 2026-07-28 multi-round-trip flow;
 * stateless 2025-era serving cannot ask, so those clients get an `isError` result at the
 * first elicitation. Each `tools/call` admits a fresh execution;
 * each pending root or owned-child elicitation travels as an `input_required` result whose
 * signed `requestState` names the exact execution, target and grant. A retry answers through
 * the same grant checks as direct invocation, then advances. No agent, model or thread is involved.
 */
export function createMcpApp<Y>(environment: McpEnvironment<Y>, options: McpAppOptions): McpApp {
  const { runtime } = environment;
  const codec = createRequestStateCodec<McpRequestState>({
    key: options.secret,
    ttlSeconds: options.requestStateTtlSeconds,
    // Bind to the method and authenticated principal; authentication itself is the app's.
    bind: (ctx) => `${ctx.mcpReq.method}\0${ctx.http?.authInfo?.clientId ?? ""}`,
  });
  const message = options.message ?? defaultMessage;
  const createExecutionId = options.createExecutionId ?? (() => crypto.randomUUID());
  const names = new Set<string>();
  const host = environment.host.operations;
  const inventory = indexInvocationTools(options.tools);
  const exposures: Exposure[] = options.tools.map((tool) => {
    const name = tool.name ?? tool.id;
    if (names.has(name)) {
      throw new Error(`Duplicate MCP tool name: ${name}`);
    }
    names.add(name);
    return {
      name,
      tool,
      inputSchema: argumentsSchema(tool),
      elicits: collectExposureElicits(inventory.reachable(tool)),
    };
  });

  function advance(
    exposure: Exposure,
    args: unknown,
    ctx: ServerContext,
  ): Promise<{ execution: string; step: InvocationStep<unknown> }> {
    const state = ctx.mcpReq.requestState<McpRequestState>();
    // Integrity and principal binding were verified by the codec before this handler ran.
    if (state !== undefined && state.tool !== exposure.tool.id) {
      invalid("requestState belongs to another tool");
    }
    const replies: {
      readonly target: McpPendingInteraction["target"];
      readonly grant: McpPendingInteraction["grant"];
      readonly outcome: Outcome<unknown, unknown>;
    }[] = [];
    if (state?.purpose === "continue") {
      if (state.pending.length || Object.keys(ctx.mcpReq.inputResponses ?? {}).length) {
        invalid("Continuation cannot submit input");
      }
    } else if (state) {
      if (!state.pending.length) {
        invalid("requestState has no pending elicitations");
      }
      for (const pending of state.pending) {
        const form = resolveForm(exposure, pending.target.program, pending.key);
        const response = inputResponse(ctx.mcpReq.inputResponses, pending.requestKey);
        if (!form || response.kind !== "elicit") {
          invalid(`Missing elicitation response for ${pending.requestKey}`);
        }
        replies.push({
          target: pending.target,
          grant: pending.grant,
          outcome:
            response.action === "accept"
              ? { ok: true, value: readForm(form, response.content) }
              : { ok: false, error: { action: response.action } },
        });
      }
    }
    const execution = state?.execution ?? createExecutionId();
    return runtime.start(() =>
      runtime.withSignal(ctx.mcpReq.signal, function* (): Generator<
        Y,
        { execution: string; step: InvocationStep<unknown> },
        unknown
      > {
        if (!state) {
          yield* host.resolve(exposure.tool, execution, {
            mode: "create-only",
            input: args,
          });
        } else {
          // Acceptance validates each exact pending target, grant and authored reply schema.
          let fresh = false;
          for (const reply of replies) {
            const receipt = yield* host.respond(exposure.tool, execution, reply);
            fresh ||= !receipt.duplicate;
          }
          if (!fresh && state.purpose !== "continue") {
            return { execution, step: yield* inspectInvocation(host, exposure.tool, execution) };
          }
        }
        return { execution, step: yield* host.run(exposure.tool, execution) };
      }),
    ).result;
  }

  async function call(
    exposure: Exposure,
    args: unknown,
    ctx: ServerContext,
  ): Promise<CallToolResult | InputRequiredResult> {
    // A rejected answer (stale, foreign or invalid) throws before advancement; the SDK
    // reports it as an `isError` tool result and the execution is unchanged.
    const { execution, step } = await advance(exposure, args, ctx);
    const meta = { "sweatpan.ts/execution": execution };
    if (step.state === "completed") {
      const value = step.value;
      // Object results also travel as structured content for clients of either era.
      const structured = value !== null && typeof value === "object" && !Array.isArray(value);
      return {
        content: [{ type: "text", text: JSON.stringify(value) ?? "null" }],
        structuredContent: structured ? value : undefined,
        _meta: meta,
      };
    }
    if (step.state === "waiting") {
      const required = step.interactions.filter((item) => item.blocking);
      const counts = new Map<string, number>();
      for (const { key } of required) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const seen = new Map<string, number>();
      const pending: McpPendingInteraction[] = [];
      const inputRequests: Record<string, ReturnType<typeof inputRequired.elicit>> = {};
      for (const interaction of required) {
        const { key, target } = interaction;
        const form = resolveForm(exposure, target.program, key);
        if (!form) {
          throw new Error(`Undeclared MCP elicitation: ${target.program}:${key}`);
        }
        const total = counts.get(key) ?? 0;
        const index = (seen.get(key) ?? 0) + 1;
        seen.set(key, index);
        const requestKey = total > 1 ? `${key}#${index}` : key;
        const elicitation: McpElicitation = {
          tool: target.program,
          key,
          context: interaction.context,
        };
        pending.push({ requestKey, target, key, grant: interaction.grant });
        inputRequests[requestKey] = inputRequired.elicit({
          mode: "form",
          message: message(elicitation),
          requestedSchema: form.requestedSchema as never,
          _meta: {
            "sweatpan.ts/elicitation": {
              ...elicitation,
              execution: target.execution,
            },
          },
        });
      }
      const requestState = await codec.mint({ tool: exposure.tool.id, execution, pending }, ctx);
      return inputRequired({ inputRequests, requestState });
    }
    if (
      step.state === "stopped" &&
      step.stop.state === "yielded" &&
      step.stop.reason === "accepted-pending"
    ) {
      const continuation = await codec.mint(
        { tool: exposure.tool.id, execution, purpose: "continue", pending: [] },
        ctx,
      );
      return {
        content: [{ type: "text", text: "Input accepted; execution pending." }],
        _meta: { ...meta, "sweatpan.ts/continue": continuation },
      };
    }
    const reason =
      step.state === "cancelled"
        ? step.reason
        : step.stop.state === "invalidated"
          ? step.stop.reason
          : `Execution stopped at ${step.stop.state}`;
    return { content: [{ type: "text", text: reason }], isError: true, _meta: meta };
  }

  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: options.name, version: options.version },
      { requestState: { verify: (state, ctx) => codec.verify(state, ctx) } },
    );
    for (const exposure of exposures) {
      server.registerTool(
        exposure.name,
        { description: exposure.tool.description, inputSchema: exposure.inputSchema },
        (args, ctx) => call(exposure, args, ctx),
      );
    }
    return server;
  });

  return {
    fetch: (request: Request, requestOptions?: McpHandlerRequestOptions) =>
      handler.fetch(request, requestOptions),
    close: () => handler.close(),
  };
}
