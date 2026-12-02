import type { ResolutionGrant } from "@sweatpan.ts/durable";

/** Signed, readable `requestState` payload. Names the exact interaction a retry answers. */
export interface McpRequestState {
  readonly tool: string;
  readonly execution: string;
  readonly key: string;
  readonly grant: ResolutionGrant;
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
