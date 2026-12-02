import type { McpHandlerRequestOptions } from "@modelcontextprotocol/server";
import type { Api } from "@standard-durability/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ToolDefinition, ToolHostMethods } from "@sweatpan.ts/tools";

type Effects = Record<string, EffectDefinition>;
type ExposedTool = ToolDefinition<StandardSchemaV1, Effects, Effects, unknown>;

/** Any executable tool. Each body keeps its own input and grants; the adapter never calls one
 * with another tool's grant. */
export type McpTool = Omit<ExposedTool, "body"> & {
  readonly body: (...args: never[]) => ReturnType<ExposedTool["body"]>;
};

/** What the adapter shows an MCP client for one pending elicitation. */
export interface McpElicitation {
  /** Durable tool identity. */
  readonly tool: string;
  /** Elicit alias in the tool declaration (`ctx.ask.<key>`). */
  readonly key: string;
  /** Normalized context recorded with the pending request. */
  readonly context: unknown;
}

export interface McpEnvironment<Y> {
  readonly host: Api<ToolHostMethods<Y>, Y>;
  readonly runtime: Runtime<Y>;
}

export interface McpAppOptions {
  readonly name: string;
  readonly version: string;
  /**
   * HMAC key, at least 32 bytes, for the multi-round-trip `requestState`. Every server
   * instance that may receive a retried call needs the same key.
   */
  readonly secret: string | Uint8Array;
  /** Lifetime of one issued requestState, in seconds. */
  readonly requestStateTtlSeconds?: number;
  /** Executable tools exposed through `tools/list` and `tools/call`. Names must be unique. */
  readonly tools: readonly McpTool[];
  /** Fresh durable execution ID for an initial `tools/call`. Defaults to `crypto.randomUUID()`. */
  readonly createExecutionId?: () => string;
  /** Human-readable elicitation text. Defaults to the key and JSON context. */
  readonly message?: (elicitation: McpElicitation) => string;
}

/**
 * Fetch-shaped MCP endpoint. Serving (Node, Workers, routing, authentication and origin
 * policy) is the caller's choice; durable progress lives in tool storage, not this object.
 */
export interface McpApp {
  /** `options.authInfo` is the caller's verified identity; requestState is bound to it. */
  fetch(request: Request, options?: McpHandlerRequestOptions): Promise<Response>;
  /** Abort in-flight exchanges. Accepted answers stay committed. */
  close(): Promise<void>;
}
