import type { Operation } from "@standard-durability/core";
import type { ResolutionGrant } from "@sweatpan.ts/durable";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ModelProvider } from "@sweatpan.ts/providers";
import type { EffectionYield } from "@sweatpan.ts/runtime-effection";
import type { receive } from "./local-dispatch.ts";
import type { LocalOperation, Reply } from "./types.ts";
import type { ToolSampleEffect } from "@sweatpan.ts/tools/internal";
import type { Turn, Move } from "./game.ts";

// A reference names one immutable configuration/version. A deployment supplies the
// registry, including private credentials and seat-authorized presentation channels.
export type Player<Y> =
  | {
      kind: "sampled";
      sample(
        request: Parameters<ToolSampleEffect["call"]>[0],
      ): Operation<Reply<ToolSampleEffect>, Y>;
    }
  | { kind: "human"; present(turn: Turn, respond: (move: Move) => Operation<void, Y>): void };

export type Offer = { match: string; grant: ResolutionGrant };

export interface LocalHostOptions {
  database: string;
  resolveProvider?: (
    runtime: Runtime<EffectionYield>,
    model: string,
  ) => ModelProvider<EffectionYield>;
}

export interface HostedAgentOptions {
  id: string;
  model: string;
}

export interface HostedAgent<I, O> {
  readonly id: string;
  readonly identity: string;
  /** Same request ID resumes this agent's invocation; a new ID starts a separate one. */
  invoke(requestId: string, input: I): Promise<O>;
  [receive](offer: string, input: I): LocalOperation<O>;
}

export interface LocalQuestion<I, O> {
  state: "question";
  input: I;
  respond(value: O): Promise<void>;
}
