import type { Operation, Outcome } from "@standard-durability/core";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ResolutionGrant } from "@sweatpan.ts/durable";
import { resolveMessage } from "@sweatpan.ts/hosting/program";
import type { ReplyPort, ReplyAcceptance } from "@sweatpan.ts/durable/program";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ToolInteractionContract } from "./contracts/internal.ts";

export { MessageValidationError as InteractionReplyInvalid } from "@sweatpan.ts/hosting/program";

/** Validate a stored request against trusted program metadata without running schemas.
 * Returns the authored alias (`key`) and declaration for the request's effect ID. */
export function declaredInteraction<D extends ToolInteractionContract["elicits"][string]>(
  program: string,
  contract: { readonly id: string; readonly elicits: Readonly<Record<string, D>> } | undefined,
  raw: unknown,
) {
  if (!contract || contract.id !== program) {
    throw new Error(`Unknown interaction program: ${program}`);
  }
  if (
    !raw ||
    typeof raw !== "object" ||
    !("effect" in raw) ||
    typeof raw.effect !== "string" ||
    !("input" in raw)
  ) {
    throw new Error("Malformed authored interaction request");
  }
  // Declarations reject duplicate effect IDs, so one stored effect names exactly one alias.
  const matches = Object.entries(contract.elicits).filter(([, effect]) => effect.id === raw.effect);
  if (matches.length === 0) {
    throw new Error(`Undeclared interaction: ${raw.effect}`);
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous interaction declaration: ${raw.effect}`);
  }
  const [key, declaration] = matches[0]!;
  return { key, declaration, request: { effect: raw.effect, input: raw.input } };
}

/** Resolve the exact submitted occurrence without running an execution. */
export function* respondToInteraction<Y>(
  runtime: Runtime<Y>,
  contract: { readonly id: string; readonly elicits: Readonly<Record<string, EffectDefinition>> },
  reply: { readonly grant: ResolutionGrant; readonly outcome: Outcome<unknown, unknown> },
  port: ReplyPort<Y>,
): Operation<ReplyAcceptance, Y> {
  return yield* resolveMessage(
    runtime,
    port,
    function* ({ binding, request }) {
      return declaredInteraction(binding, contract, request).declaration;
    },
    reply,
    () => {},
  );
}
