import type { Operation, Outcome } from "@standard-durability/core";
import type {
  AcceptedHistory,
  JournalReader,
  JournalSnapshot,
  ResolutionGrant,
} from "@sweatpan.ts/durable";
import type { ToolInteractionContract } from "./contracts/internal.ts";
import type { ToolInteractionRecord } from "./contracts/host.ts";
import { domainOutcome } from "./domain-outcome.ts";
import { declaredInteraction } from "./interaction-request.ts";

type Snapshot<Y> = JournalSnapshot<unknown, unknown, unknown> & {
  history: AcceptedHistory<unknown, unknown, unknown, Y>;
};

type Interaction = {
  effect: string;
  input: unknown;
} & (
  | { state: "open"; grant: ResolutionGrant; blocking: boolean }
  | { state: "replied"; outcome: Outcome<unknown, unknown> }
  | { state: "failed"; error: string }
  | { state: "blocked" | "cancelled" }
);

type ToolEvent = { id: string; sequence: number; interaction?: Interaction };

/** One ordered view of declared exchanges and child call sites. A submission
 * occupies its send position, even if it resolves before (or without) a read.
 * Input stays in caller form; decoding for a renderer belongs to the client. */
export function* readToolEvents<Y>(
  reader: Pick<JournalReader<unknown, unknown, unknown, unknown, unknown, Y>, "readSubmission">,
  snapshot: Snapshot<Y>,
  contract: ToolInteractionContract | undefined,
): Operation<ToolEvent[], Y> {
  const effects = new Set(Object.values(contract?.elicits ?? {}).map((def) => def.id));
  const events: ToolEvent[] = [];
  function* visit(
    id: string,
    sequence: number,
    raw: unknown,
    result?: Outcome<unknown, unknown>,
  ): Operation<void, Y> {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("effect" in raw) ||
      typeof raw.effect !== "string" ||
      !("input" in raw)
    ) {
      throw new Error("Malformed tool request");
    }
    if (!effects.has(raw.effect)) {
      events.push({ id, sequence });
      return;
    }
    const { request: base } = declaredInteraction(snapshot.program, contract, raw);
    function append(interaction: Interaction, occurrence = id) {
      events.push({ id: occurrence, sequence, interaction });
    }
    if ("resource" in raw) {
      // Pending sends are not publications. Allocation, observation and release
      // are not distinct user interactions either.
      if (
        !result ||
        !raw.resource ||
        typeof raw.resource !== "object" ||
        !("kind" in raw.resource) ||
        raw.resource.kind !== "send"
      ) {
        return;
      }
      if (!reader.readSubmission) {
        throw new Error("Missing submission projection");
      }
      const message = yield* reader.readSubmission(id);
      if (!message || message.item.request.effect !== base.effect) {
        throw new Error("Missing or mismatched submission");
      }
      const { winner, closed, item } = message;
      if (winner) {
        append({ ...base, state: "replied", outcome: winner.outcome }, item.grant.requestId);
      } else if (closed) {
        append({ ...base, state: "cancelled" }, item.grant.requestId);
      } else {
        append(
          { ...base, state: "open", grant: item.grant, blocking: item.blocking },
          item.grant.requestId,
        );
      }
      return;
    }
    if (result) {
      if (result.ok) {
        append({ ...base, state: "replied", outcome: domainOutcome(result.value) });
      } else if (typeof result.error === "string") {
        append({ ...base, state: "failed", error: result.error });
      } else {
        throw new Error("Invalid tool delivery error");
      }
      return;
    }
    const cancelled = snapshot.cancellation?.requestId === id;
    append({ ...base, state: cancelled ? "cancelled" : "blocked" });
  }

  const { history, cancellation } = snapshot;
  for (let offset = 0; offset < history.end.position; ) {
    const page = yield* history.read(offset, Math.min(128, history.end.position - offset));
    if (!page.length) {
      throw new Error("Incomplete tool interaction history");
    }
    for (const entry of page) {
      if (entry.sequence !== offset) {
        throw new Error("Out-of-order tool interaction history");
      }
      yield* visit(entry.receipt, entry.sequence, entry.request, entry.outcome);
      offset++;
    }
  }
  if (snapshot.status === "running" && snapshot.pending) {
    const { id, sequence, request } = snapshot.pending;
    yield* visit(id, sequence, request);
  } else if (
    cancellation &&
    !events.some((event) => event.interaction && event.sequence === cancellation.position)
  ) {
    yield* visit(cancellation.requestId, cancellation.position, cancellation.request);
  }
  return events;
}

/** Direct inspection never returns a live response grant in the history. */
export function interactionRecords(events: readonly ToolEvent[]): ToolInteractionRecord[] {
  const records: ToolInteractionRecord[] = [];
  for (const { sequence, interaction } of events) {
    if (!interaction) {
      continue;
    }
    if (interaction.state === "open") {
      const { effect, input, blocking } = interaction;
      records.push({ sequence, effect, input, state: blocking ? "waiting" : "blocked" });
    } else {
      records.push({ sequence, ...interaction });
    }
  }
  return records;
}
