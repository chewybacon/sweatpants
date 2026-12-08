import type { ComponentType } from "react";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { ToolInteractionView } from "@sweatpan.ts/chat-client";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ToolInteractionContract } from "@sweatpan.ts/tools/internal";
import type { ToolUICopy } from "./contracts.ts";

/** Internal variance constraint: the concrete component determines its reply type. */
export type RespondingProps = { readonly onRespond: (value: never) => void };

/** Internal instruction yielded by `ctx.render(Component, props)` inside an interaction generator. */
export interface RenderInstruction {
  readonly kind: "render";
  readonly component: ComponentType<any>;
  readonly props: Record<string, unknown>;
}

/** Internal instruction yielded by `ctx.ensure(cleanup)` inside an interaction generator. */
export interface EnsureInstruction {
  readonly kind: "ensure";
  readonly cleanup: () => void;
}

/** Internal union of instructions an interaction generator may yield. */
export type InteractionInstruction = RenderInstruction | EnsureInstruction;

/** Internal brand distinguishing `ctx.decline(error)` from ordinary reply values. */
export const DECLINE_BRAND = Symbol("sweatpants.interactionDecline");

/** Internal symbol gating access to private tool UI fields. */
export const TOOL_UI = Symbol("sweatpants.toolUI");

/** Internal erased generator context. */
export interface ErasedRenderContext {
  render(
    component: ComponentType<any>,
    props: Record<string, unknown>,
  ): Generator<InteractionInstruction, unknown, unknown>;
  ensure(cleanup: () => void): Generator<InteractionInstruction, void, unknown>;
  decline(error?: unknown): unknown;
  readonly interaction: ToolInteractionView;
}

/** Internal erased multi-step generator handler. */
export type ErasedInteractionGenerator = (
  input: unknown,
  ctx: ErasedRenderContext,
) => Iterator<InteractionInstruction, unknown, unknown>;

/** Internal erased handler: a single-step component or a multi-step generator. */
export type ErasedInteractionHandler =
  | { readonly kind: "component"; readonly component: ComponentType<any> }
  | { readonly kind: "generator"; readonly generator: ErasedInteractionGenerator };

/** Internal registration for one declared elicitation, keyed by effect ID. */
export interface ToolUIEffect {
  readonly key: string;
  readonly definition: EffectDefinition;
  readonly handler?: ErasedInteractionHandler;
  readonly summary?: ComponentType<any>;
}

/** Internal runtime representation behind the opaque `ToolUI` contract. */
export interface ToolUIInternals {
  readonly contract: ToolInteractionContract;
  readonly name: string | undefined;
  readonly copy: ToolUICopy | undefined;
  readonly effects: ReadonlyMap<string, ToolUIEffect>;
  readonly resultSchema: StandardSchemaV1<unknown, unknown> | undefined;
  readonly result: ComponentType<any> | undefined;
  readonly render: ComponentType<any> | undefined;
}
