import type { Operation, Outcome } from "@standard-durability/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ChatSampling } from "@sweatpan.ts/chat";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { EffectCapabilities } from "@sweatpan.ts/hosting";
import { type ToolDefinition } from "@sweatpan.ts/tools";
import {
  implementTool as implementBaseTool,
  type ToolCapabilityHandlers,
} from "@sweatpan.ts/tools/internal";

/** Context available inside chat tool capability handlers. */
export interface ChatToolCapabilityContext<Y> {
  readonly effects: EffectCapabilities<Y>;
  readonly sampling: ChatSampling<Y>;
}

/** Exhaustive capability map for a chat tool. Each handler may return a plain value
 * (usable in standalone or chat hosts) or an `Operation<Outcome<...>>` using `context.sampling`. */
export type ChatToolCapabilityHandlers<D extends Record<string, EffectDefinition>> = {
  readonly [K in keyof D as D[K] extends ToolDefinition<any, any, any, any>
    ? never
    : K]: D[K] extends EffectDefinition<infer C, unknown, unknown, infer O, infer E>
    ? <Y>(input: C, context: ChatToolCapabilityContext<Y>) => O | Operation<Outcome<O, E>, Y>
    : never;
};

/** Exhaustively implement every host capability declared on a tool.
 * Missing a capability is a compile-time error. Works for both sync handlers (usable in
 * standalone or chat hosts) and portable chat-sampling handlers without `<Y>` generics. */
export function implementTool<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
  const H extends ChatToolCapabilityHandlers<D>,
>(
  tool: ToolDefinition<S, D, L, R>,
  handlers: H,
): <Y>(context: {
  readonly effects: EffectCapabilities<Y>;
  readonly sampling?: ChatSampling<Y>;
}) => Operation<void, Y> {
  return function* <Y>(context: {
    readonly effects: EffectCapabilities<Y>;
    readonly sampling?: ChatSampling<Y>;
  }) {
    const install = implementBaseTool<S, D, L, R, ChatToolCapabilityContext<Y>, Y>(
      tool,
      handlers as unknown as ToolCapabilityHandlers<D, ChatToolCapabilityContext<Y>, Y>,
    );
    yield* install(context as ChatToolCapabilityContext<Y>);
  };
}
