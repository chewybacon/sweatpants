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
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import type { HostedResult } from "@sweatpan.ts/hosting";
import type { ToolDefinition } from "@sweatpan.ts/tools";
import type { McpApp, McpAppOptions, McpEnvironment, McpElicitation } from "./contracts.ts";
import { projectForm, readForm, toJsonSchema } from "./forms.ts";
import type { McpForm, McpRequestState } from "./types.ts";

type Effects = Record<string, EffectDefinition>;
/** Exposed bodies are only ever run by the host with their own admitted input. */
type ExposedTool = ToolDefinition<StandardSchemaV1, Effects, Effects, unknown>;

interface Exposure {
  readonly name: string;
  readonly tool: ExposedTool;
  readonly inputSchema: StandardSchemaWithJSON;
  /** Declared elicitations by effect ID. Only these may become MCP input requests. */
  readonly elicits: ReadonlyMap<string, { readonly key: string; readonly form: McpForm }>;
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
function argumentsSchema(tool: ExposedTool): StandardSchemaWithJSON {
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

/**
 * Expose executable tools over MCP. Elicitation uses the 2026-07-28 multi-round-trip flow;
 * stateless 2025-era serving cannot ask, so those clients get an `isError` result at the
 * first elicitation. Each `tools/call` admits a fresh execution;
 * each elicitation travels as an `input_required` result whose signed `requestState`
 * names the exact execution and grant. A retry answers through the same grant checks as
 * direct invocation, then advances. No agent, model or thread is involved.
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
  const exposures: Exposure[] = options.tools.map((entry) => {
    const tool = entry as ExposedTool;
    const name = tool.name ?? tool.id;
    if (names.has(name)) {
      throw new Error(`Duplicate MCP tool name: ${name}`);
    }
    names.add(name);
    const elicits = new Map(
      Object.entries(tool.elicits).map(([key, effect]) => [
        effect.id,
        { key, form: projectForm(`${tool.id}.${key}`, effect) },
      ]),
    );
    return { name, tool, inputSchema: argumentsSchema(tool), elicits };
  });

  function advance(
    exposure: Exposure,
    args: unknown,
    ctx: ServerContext,
  ): Promise<{ execution: string; result: HostedResult<unknown, CapabilityRequest> }> {
    const state = ctx.mcpReq.requestState<McpRequestState>();
    // Integrity and principal binding were verified by the codec before this handler ran.
    if (state !== undefined && state.tool !== exposure.tool.id) {
      invalid("requestState belongs to another tool");
    }
    let outcome: Outcome<unknown, unknown> | undefined;
    if (state) {
      const elicit = [...exposure.elicits.values()].find((entry) => entry.key === state.key);
      const response = inputResponse(ctx.mcpReq.inputResponses, state.key);
      if (!elicit || response.kind !== "elicit") {
        invalid(`Missing elicitation response for ${state.key}`);
      }
      outcome =
        response.action === "accept"
          ? { ok: true, value: readForm(elicit.form, response.content) }
          : { ok: false, error: { action: response.action } };
    }
    const execution = state?.execution ?? createExecutionId();
    return runtime.start(() =>
      runtime.withSignal(ctx.mcpReq.signal, function* () {
        if (!state) {
          return { execution, result: yield* host.invoke(exposure.tool, execution, args) };
        }
        // Acceptance validates the exact pending grant and authored reply schema.
        yield* host.respond(exposure.tool, execution, {
          grant: state.grant,
          outcome: outcome!,
        });
        return { execution, result: yield* host.run(exposure.tool, execution) };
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
    const { execution, result } = await advance(exposure, args, ctx);
    const meta = { "sweatpan.ts/execution": execution };
    if (result.state === "completed") {
      const value = result.value;
      // Object results also travel as structured content for clients of either era.
      const structured = value !== null && typeof value === "object" && !Array.isArray(value);
      return {
        content: [{ type: "text", text: JSON.stringify(value) }],
        structuredContent: structured ? value : undefined,
        _meta: meta,
      };
    }
    if (result.state === "waiting") {
      const elicit = exposure.elicits.get(result.pending.request.effect);
      if (!elicit) {
        throw new Error(`Undeclared MCP elicitation: ${result.pending.request.effect}`);
      }
      const elicitation = {
        tool: exposure.tool.id,
        key: elicit.key,
        context: result.pending.request.input,
      };
      const requestState = await codec.mint(
        { tool: exposure.tool.id, execution, key: elicit.key, grant: result.grant },
        ctx,
      );
      return inputRequired({
        inputRequests: {
          [elicit.key]: inputRequired.elicit({
            mode: "form",
            message: message(elicitation),
            requestedSchema: elicit.form.requestedSchema as never,
            _meta: { "sweatpan.ts/elicitation": { ...elicitation, execution } },
          }),
        },
        requestState,
      });
    }
    const reason =
      result.state === "cancelled" || result.state === "invalidated"
        ? result.reason
        : `Execution stopped at ${result.state}`;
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
