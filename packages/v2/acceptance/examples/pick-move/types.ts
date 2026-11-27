import type { Operation } from "@standard-durability/core";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { EffectionYield } from "@sweatpan.ts/runtime-effection";
import type { HostedAgent } from "./contracts.ts";

export type Effects = Record<string, EffectDefinition>;
export type LocalOperation<T> = Operation<T, EffectionYield>;
export type ElicitInput<E extends EffectDefinition> = Parameters<E["call"]>[0];
export type Reply<E extends EffectDefinition> =
  E extends EffectDefinition<infer _C, infer O> ? O : never;
export type Responder<E extends EffectDefinition> = HostedAgent<ElicitInput<E>, Reply<E>> | null;
