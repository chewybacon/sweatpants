import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { Operation } from "@standard-durability/core";
import type { JournalReader } from "@sweatpan.ts/durable";
import type { InvocationReply } from "@sweatpan.ts/tools";
import type { Diagnostic, Interaction, Mode, Phase, Snapshot } from "../playground.ts";
import {
  diagnostic,
  Fault,
  incompatible,
  invalid,
  type Access,
  type Admission,
  type Environment,
  type Journal,
} from "./types.ts";

type Reader<Y> = JournalReader<unknown, unknown, unknown, unknown, unknown, Y>;
type Reply = Required<InvocationReply>;

/** Traverse serial owned calls in acceptance order. A parent's receipt follows
 * its child's work. Cancelled children remain reachable at the cancelled edge. */
export function* inspect<Y>(
  journal: Journal<Y>,
  { functions, same }: Environment<Y>,
  admitted: Admission,
  mode: Mode,
  access: Access,
  busy: boolean,
  stop?: Diagnostic,
) {
  const root = yield* journal.read();
  const runId = journal.id;
  const canAdvance =
    access.can("resume", runId) || access.can("respond", runId) || access.can("cancel", runId);
  const progress: Snapshot["progress"] = [];
  const waits: Snapshot["waits"] = [];
  const activeChildren: string[] = [];
  const interactions: Interaction[] = [];
  const receipts: Reply[] = [];
  const cancellation =
    root.cancellation ?? (root.status === "running" ? root.cancellationRequested : undefined);
  function* visit(reader: Reader<Y>, phase: Phase): Operation<void, Y> {
    const isRoot = reader.id === runId;
    const stored = isRoot ? root : yield* reader.read();
    const tool = isRoot ? undefined : functions.labels.get(stored.program);
    if (!isRoot && stored.status === "running") {
      activeChildren.push(reader.id);
    }
    const { history } = stored;
    function action(effect: string) {
      if (!tool) {
        return isRoot ? effect || "invalid request" : "record";
      }
      return tool.questions.get(effect) ?? tool.actions.get(effect) ?? "record";
    }
    function* descend(id: string, cleanup: boolean) {
      const children = yield* reader.readChildren(id);
      for (const link of children) {
        const child = yield* reader.openChild(link.childId);
        yield* visit(child, cleanup ? "cleanup" : phase);
      }
    }
    const cancelled = stored.cancellation;
    for (let index = 0; index <= history.end.position; index++) {
      const entry = yield* history.at(index);
      const pending = stored.status === "running" ? stored.pending : undefined;
      if (
        cancelled?.position === index &&
        cancelled.requestId !== (entry?.receipt ?? pending?.id)
      ) {
        yield* descend(cancelled.requestId, false);
      }
      if (index === history.end.position) {
        break;
      }
      if (
        !entry ||
        entry.sequence !== index ||
        !entry.receipt ||
        (index + 1 === history.end.position && entry.receipt !== history.end.receipt)
      ) {
        throw new Error("Incomplete history");
      }
      yield* descend(entry.receipt, entry.scope?.phase === "cleanup");
      const accepted = entry.outcome;

      const outcome = accepted.ok ? accepted.value : undefined;
      const failed =
        !accepted.ok ||
        !!(outcome && typeof outcome === "object" && "ok" in outcome && outcome.ok === false);
      const request = entry.request as CapabilityRequest;
      if ("resource" in request) {
        if (!reader.readSubmission) {
          throw new Error("Missing submission reader");
        }
        const message = yield* reader.readSubmission(entry.receipt);
        if (message?.winner) {
          receipts.push({
            grant: message.item.grant,
            target: { execution: reader.id, program: stored.program },
            outcome: message.winner.raw,
          });
        }
        continue;
      }
      progress.push({
        sequence: progress.length,
        action: action(request.effect),
        outcome: failed ? "failed" : "accepted",
      });
    }
    for (const item of stored.publications ?? []) {
      const key = tool?.questions.get(item.request.effect);
      if (!tool || !key) {
        stop = incompatible;
        continue;
      }
      if (canAdvance && !access.can("effect", item.request.effect)) {
        stop = diagnostic("access-denied", "This effect is no longer permitted.");
        continue;
      }
      if (item.blocking) {
        waits.push({
          child: reader.id,
          tool: tool.name,
          key,
          phase: item.scope.phase === "cleanup" ? "cleanup" : phase,
        });
      }
      interactions.push({
        key,
        request: { effect: item.request.effect, input: item.context },
        target: { execution: reader.id, program: stored.program },
        grant: item.grant,
      });
    }
    if (stored.status !== "running" || !stored.pending) {
      return;
    }
    const pending = stored.pending;
    const request = pending.request as CapabilityRequest;
    const cleanup = pending.scope?.phase === "cleanup" || phase === "cleanup";
    if (
      canAdvance &&
      isRoot &&
      stored.children &&
      (!access.can("call", request.effect) || !access.can("visible", request.effect))
    ) {
      stop = diagnostic("access-denied", "This call is no longer permitted.");
    }
    if (canAdvance && !isRoot && !access.can("effect", request.effect)) {
      stop = diagnostic("access-denied", "This effect is no longer permitted.");
    }
    if (stored.occupied && !busy) {
      stop = diagnostic(
        "uncertain-effect",
        "Unconfirmed delivery: " + action(request.effect) + ". Reconcile before continuing.",
      );
    }
    if (stored.children) {
      const links = yield* reader.readChildren(pending.id);
      if (!same(links, stored.children)) {
        throw new Error("Child mismatch");
      }
      yield* descend(pending.id, cleanup);
    }
  }
  try {
    yield* visit(journal, "body");
  } catch {
    stop = incompatible;
  }
  const actions: Snapshot["actions"] = [];
  const base = {
    runId,
    mode,
    progress,
    activeChildren,
    waits,
    actions,
    source: access.can("source", runId) ? admitted.source : undefined,
    input: access.can("input", runId) ? admitted.input : undefined,
    cancellationReason: cancellation?.reason,
  };
  function view(): Snapshot {
    if (root.status === "cancelled") {
      return {
        ...base,
        state: "cancelled",
        reason: root.reason,
        failure: root.failure
          ? diagnostic(root.failure === "limit" ? "limit" : "cleanup-failed", "Cleanup failed.")
          : undefined,
      };
    }
    if (root.status === "completed") {
      return { ...base, ...root.value };
    }
    const canReply =
      interactions.length && access.can("respond", runId) && access.can("interactions", runId);
    if (canReply && (!stop || stop.code === "uncertain-effect")) {
      actions.push("respond");
    }
    if (stop) {
      return { ...base, state: "stopped", diagnostic: stop };
    }
    if (!busy) {
      if (!waits.length && access.can("resume", runId)) {
        actions.push("resume");
      }
      if (!cancellation && root.pending && access.can("cancel", runId)) {
        actions.push("cancel");
      }
    }
    return { ...base, state: waits.length ? "waiting" : "pending" };
  }
  const snapshot = view();
  return { snapshot, receipts, interactions: actions.includes("respond") ? interactions : [] };
}

/** Store the original wire reply on the same accepted record as its resolved
 * outcome. Duplicate detection never replays a resolver or consults a later wait. */
export function* respond<Y>(
  { functions, same }: Environment<Y>,
  journal: Journal<Y>,
  observation: { receipts: Reply[]; interactions: Interaction[] },
  reply: Reply,
  bytes: number,
  requestLimit: number,
) {
  const { target, grant } = reply;
  const prior = observation.receipts.find((item) => same(item.grant, grant));
  if (prior) {
    if (!same(prior, reply)) {
      throw new Fault(
        "conflict",
        diagnostic("reply-conflict", "This reply differs from the accepted reply."),
      );
    }
    return true;
  }
  if (bytes > requestLimit) {
    return invalid("limit", "Reduce the encoded reply size.");
  }
  if (
    !observation.interactions.some((item) => same(item.target, target) && same(item.grant, grant))
  ) {
    throw new Fault("stale", diagnostic("stale", "Refresh the current interaction."));
  }

  const accepted = yield* functions.respond(journal, reply);
  if (!accepted) {
    return invalid("invalid-reply", "Choose an available option.");
  }
  return accepted.duplicate;
}
