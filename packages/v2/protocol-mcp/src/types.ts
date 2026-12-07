import type { ResolutionGrant } from "@sweatpan.ts/durable";
import type { InvocationTarget } from "@sweatpan.ts/tools";

/** One pending root or child interaction named inside signed `requestState`. */
export interface McpPendingInteraction {
  /** Key used in MCP `inputRequests` / `inputResponses`. */
  readonly requestKey: string;
  /** Exact root or owned descendant execution address. */
  readonly target: InvocationTarget;
  /** Declared effect ID on `target.program`. */
  readonly effect: string;
  /** Authored elicit alias on `target.program`. */
  readonly key: string;
  readonly grant: ResolutionGrant;
}

/** Signed, readable `requestState` payload. Names the exact interaction(s) a retry answers. */
export interface McpRequestState {
  readonly tool: string;
  readonly execution: string;
  readonly pending: readonly McpPendingInteraction[];
}

/** MCP restricted form schema plus how to convert an accepted form back to the authored reply. */
export interface McpForm {
  readonly requestedSchema: {
    readonly type: "object";
    readonly properties: Record<string, Record<string, unknown>>;
    readonly required: string[] | undefined;
  };
  /** True when a non-object authored reply travels as the form's `value` field. */
  readonly wrapped: boolean;
}
