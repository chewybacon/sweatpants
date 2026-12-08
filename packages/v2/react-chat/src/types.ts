import type { ComponentType } from "react";
import type { ToolPresentationQuestion } from "@sweatpan.ts/chat-client";

/** Internal variance constraint: the concrete component determines its reply type. */
export type RespondingProps = { readonly onRespond: (value: never) => void };

/** Internal instruction yielded by ctx.render(Component, props) inside a plugin generator. */
export interface RenderInstruction {
  readonly kind: "render";
  readonly component: ComponentType<any>;
  readonly props: Record<string, unknown>;
}

/** Internal instruction yielded by ctx.ensure(cleanup) inside a plugin generator. */
export interface CleanupInstruction {
  readonly kind: "ensure";
  readonly cleanup: () => void;
}

/** Internal union of portable plugin generator instructions. */
export type PluginInstruction = RenderInstruction | CleanupInstruction;

/** Internal erased handler invoked by the plugin runner for an open question. */
export type ErasedPluginElicitHandler = (
  input: unknown,
  ctx: {
    render<Props extends RespondingProps>(
      component: ComponentType<Props>,
      props: Omit<Props, "onRespond">,
    ): Generator<PluginInstruction, Parameters<Props["onRespond"]>[0], unknown>;
    ensure(cleanup: () => void): Generator<PluginInstruction, void, unknown>;
    readonly question: ToolPresentationQuestion;
  },
) => Generator<PluginInstruction, unknown, unknown>;

/** Internal brand distinguishing `decline(error)` from ordinary response values. */
export const PLUGIN_DECLINE_BRAND = Symbol("sweatpants.pluginDecline");

/** Internal symbol gating access to private plugin execution fields. */
export const PLUGIN_INTERNALS = Symbol("sweatpants.toolPlugin");

/** Internal runtime representation carried behind the opaque ToolUIPlugin contract. */
export interface ToolPluginInternals {
  readonly contract: import("@sweatpan.ts/tools/internal").ToolInteractionContract;
  readonly copy?: import("./contracts.ts").ToolPluginCopy;
  /** Single-step `.elicit({ key: Component })` components, rendered directly by effect ID. */
  readonly elicitComponents: ReadonlyMap<string, ComponentType<any>>;
  /** Multi-step `.onElicit({ *key() {} })` generator handlers, run by the provider's runner. */
  readonly elicitHandlers: ReadonlyMap<string, ErasedPluginElicitHandler>;
  readonly renderAnswered: (question: ToolPresentationQuestion) => import("react").ReactNode;
  readonly renderResult?: (
    part: Extract<import("@sweatpan.ts/chat-client").ToolPart, { readonly state: "completed" }>,
  ) => import("react").ReactNode;
}
