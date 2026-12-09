import type { Operation, Outcome } from "@standard-durability/core";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import type {
  Acceptance,
  Interactions,
  PendingRequest,
  ResolutionGrant,
} from "@sweatpan.ts/durable";
import { validateEffectOutcome } from "@sweatpan.ts/hosting";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ToolInteractionContract } from "./contracts/internal.ts";

/** Validation failed before submitting a reply to journal interaction ingress. */
export class InteractionReplyInvalid extends Error {
  override readonly name = "InteractionReplyInvalid";
}

export function waitingRequest(
  pending: PendingRequest<unknown> | undefined,
  grant: ResolutionGrant,
) {
  if (!pending || pending.id !== grant.requestId) {
    throw new Error("Registered interaction has no matching pending request");
  }
  return pending;
}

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

/** Shared participant-reply ingress: look up the exact grant's stored request, verify
 * it against the trusted tool contract, validate/normalize the authored Outcome, then
 * commit through journal interactions without advancing or running session config. */
export function* respondToInteraction<Y>(
  runtime: Pick<Runtime<Y>, "fromPromise" | "composition">,
  interactions: Pick<Interactions<unknown, unknown, unknown, Y>, "request" | "respond">,
  contract: { readonly id: string; readonly elicits: Readonly<Record<string, EffectDefinition>> },
  reply: { readonly grant: ResolutionGrant; readonly outcome: Outcome<unknown, unknown> },
): Operation<Acceptance<CapabilityRequest, unknown, string>, Y> {
  const raw = yield* interactions.request(reply.grant);
  const { request, declaration } = declaredInteraction(contract.id, contract, raw);
  const validated = yield* runtime.composition.catchError(
    () => validateEffectOutcome(runtime, declaration, request.input, reply.outcome),
    function* (error) {
      throw new InteractionReplyInvalid(String(error), { cause: error });
    },
  );
  return (yield* interactions.respond(reply.grant, {
    ok: true,
    value: validated,
  })) as Acceptance<CapabilityRequest, unknown, string>;
}
