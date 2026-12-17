import type { Operation } from "@standard-durability/core";
import type { ScopeBoundary } from "@sweatpan.ts/execution";
import type { JournalBindingOptions, JournalRecord, JournalRecords } from "./contracts.ts";
import type {
  Publication,
  ReplyAcceptance,
  ReplyCandidate,
  ResourceJournal,
  ResourceSlot,
} from "./resource-contracts.ts";
import { JournalAuthorityError, JournalConflict } from "./conflict.ts";

function invariant(condition: unknown): asserts condition {
  if (!condition) {
    throw new Error("Incompatible resource ownership or history");
  }
}

function contains(boundary: ScopeBoundary, owner: string) {
  return boundary.scopeId === owner || boundary.ancestors?.includes(owner);
}

/** Never infer nesting from an identifier. A descendant may run while an ancestor owns a slot. */
export function* liveResources<Y>(
  records: JournalRecords<Y>,
  id: string,
  current: JournalRecord,
  scope?: ScopeBoundary,
) {
  const live: ResourceSlot[] = [];
  for (const key of current.obligations ?? []) {
    const slot = (yield* records.request(id, key))?.resource;
    invariant(slot && slot.ref.allocation === key && !slot.release);
    invariant(!scope || contains(scope, slot.owner.scopeId));
    live.push(slot);
  }
  return live;
}

export function* fenceResources<Y>(
  records: JournalRecords<Y>,
  id: string,
  current: JournalRecord,
  reason: string,
  scope?: ScopeBoundary,
) {
  for (const slot of yield* liveResources(records, id, current)) {
    if (slot.invalidated !== undefined || slot.winner) {
      continue;
    }
    const lineage = [...(scope?.ancestors ?? []), scope?.scopeId];
    const start = scope?.maskOwner ? lineage.indexOf(scope.maskOwner) : -1;
    if (
      (start >= 0 && lineage.slice(start).includes(slot.owner.scopeId)) ||
      (scope?.phase === "cleanup" && slot.owner.phase === "cleanup")
    ) {
      continue;
    }
    slot.invalidated = reason;
    delete slot.dependency;
    yield* records.setRequest(id, slot.ref.allocation, { resource: slot });
  }
}

function publication(slot: ResourceSlot): Publication {
  invariant(slot.publication);
  return { ...slot.publication, blocking: !!slot.dependency };
}

export function* publications<Y>(records: JournalRecords<Y>, id: string, current: JournalRecord) {
  const open: Publication[] = [];
  for (const slot of yield* liveResources(records, id, current)) {
    if (slot.publication && !slot.winner && slot.invalidated === undefined) {
      open.push(publication(slot));
    }
  }
  return open;
}

/** All methods execute inside the journal's existing transaction. The only writes
 * that advance history are accepted owner instructions, never a reply. */
export function createResources<Y>(
  records: JournalRecords<Y>,
  id: string,
  equals: JournalBindingOptions["equals"],
  read: () => Operation<JournalRecord, Y>,
  accept: (id: string, value: unknown) => Operation<unknown, Y>,
): ResourceJournal<Y> {
  function* lookup(candidate: ReplyCandidate) {
    candidate.authorize();
    const key = "grant" in candidate ? candidate.grant.requestId : candidate.address.ref.allocation;
    const record = yield* records.request(id, key);
    const slot = record?.resource;
    if (!slot) {
      throw new JournalAuthorityError("unknown-grant", "Unknown resource grant");
    }
    const message = slot.publication;
    if (
      !message ||
      !("grant" in candidate
        ? equals(message.grant, candidate.grant)
        : equals(message.replyTo, candidate.address) &&
          equals(slot.ref, candidate.address.ref) &&
          slot.effect === candidate.address.effect &&
          slot.binding === candidate.address.binding)
    ) {
      throw new JournalAuthorityError("unknown-grant", "Unknown resource grant");
    }
    if (slot.winner) {
      if (!equals(slot.winner.raw, candidate.raw)) {
        throw new JournalAuthorityError("conflicting-outcome", "Conflicting original reply");
      }
      return {
        occurrence: message.grant,
        receipt: slot.winner.receipt,
        duplicate: true,
      } satisfies ReplyAcceptance;
    }
    const current = yield* read();
    if (
      slot.invalidated !== undefined ||
      slot.release ||
      current.snapshot.status !== "running" ||
      !current.obligations?.includes(key)
    ) {
      throw new JournalAuthorityError("revoked-grant", "Resource is closed");
    }
    const allocated = yield* records.accepted(id, slot.ref.allocation);
    invariant(
      allocated?.outcome.ok &&
        equals(allocated.outcome.value, slot.ref) &&
        equals(allocated.scope, slot.owner) &&
        equals(allocated.request, slot.allocation.request),
    );
    invariant(slot.submission);
    const submitted = yield* records.accepted(id, slot.submission);
    invariant(
      submitted?.outcome.ok &&
        equals(submitted.request, {
          ...message.request,
          resource: { kind: "send", ref: slot.ref, binding: slot.binding },
        }),
    );
    return slot;
  }
  return {
    *request(grant) {
      const item = (yield* records.request(id, grant.requestId))?.resource?.publication;
      if (!item || !equals(item.grant, grant)) {
        throw new JournalAuthorityError("unknown-grant", "Unknown resource grant");
      }
      return item.request;
    },
    *inspect(candidate) {
      const found = yield* lookup(candidate);
      return found && "ref" in found ? publication(found) : found;
    },
    *resolve(candidate, expected, outcome) {
      const slot = yield* lookup(candidate);
      invariant(slot);
      if ("duplicate" in slot) {
        return slot;
      }
      // A first observation may have parked while asynchronous validation ran.
      invariant(equals(slot.publication, { ...expected, blocking: false }));
      const receipt = crypto.randomUUID();
      slot.winner = { raw: candidate.raw, outcome, receipt };
      yield* records.setRequest(id, slot.ref.allocation, { resource: slot });
      return { occurrence: expected.grant, receipt, duplicate: false };
    },
    *apply(pending, context, authorize) {
      authorize();
      const current = yield* read();
      const state = current.snapshot;
      if (state.status !== "running" || !equals(state.pending, pending)) {
        throw new JournalConflict("Stale resource boundary");
      }
      const { scope, request } = pending;
      const cmd = request.resource;
      invariant(scope && !state.children && cmd.binding);
      const authority = yield* records.request(id, pending.id);
      invariant(!authority);
      let value: unknown;
      if (cmd.kind === "allocate") {
        const ref = { allocation: pending.id, id: crypto.randomUUID() };
        const slot: ResourceSlot = {
          ref,
          owner: scope,
          effect: request.effect,
          binding: cmd.binding,
          allocation: pending,
        };
        (current.obligations ??= []).push(pending.id);
        yield* records.setRequest(id, pending.id, { resource: slot });
        value = ref;
      } else {
        const key = cmd.ref.allocation;
        const slot = (yield* records.request(id, key))?.resource;
        invariant(
          slot &&
            equals(slot.ref, cmd.ref) &&
            slot.effect === request.effect &&
            slot.binding === cmd.binding,
        );
        invariant(current.obligations && current.obligations.includes(key) && !slot.release);
        invariant(
          cmd.kind === "send"
            ? contains(scope, slot.owner.scopeId)
            : scope.scopeId === slot.owner.scopeId,
        );
        const allocated = yield* records.accepted(id, key);
        invariant(
          allocated?.outcome.ok &&
            equals(allocated.outcome.value, slot.ref) &&
            equals(allocated.scope, slot.owner),
        );
        if (cmd.kind === "release") {
          invariant(scope.phase === "cleanup");
          slot.release = pending.id;
          delete slot.dependency;
          current.obligations = current.obligations.filter((other) => other !== key);
          value = slot.ref;
        } else {
          invariant(slot.invalidated === undefined);
          if (cmd.kind === "send") {
            invariant(!slot.publication);
            slot.submission = pending.id;
            slot.publication = {
              replyTo: { effect: slot.effect, binding: slot.binding, ref: slot.ref },
              grant: { requestId: key, resolutionId: crypto.randomUUID() },
              request: { effect: request.effect, input: request.input },
              context,
              scope: slot.owner,
              binding: cmd.binding,
              blocking: false,
            };
            value = { message: pending.id };
          } else {
            invariant(cmd.kind === "receive" && slot.publication && slot.submission);
            if (slot.dependency) {
              invariant(equals(slot.dependency, pending));
            }
            if (!slot.winner) {
              if (!slot.dependency) {
                slot.dependency = pending;
                yield* records.setRequest(id, key, { resource: slot });
              }
              const { grant } = slot.publication;
              return {
                state: "waiting",
                grant,
                pending: { ...pending, request: slot.publication.request },
              };
            }
            delete slot.dependency;
            value = { resolution: slot.winner.receipt, outcome: slot.winner.outcome };
          }
        }
        yield* records.setRequest(id, key, { resource: slot });
      }
      yield* records.set(id, current);
      yield* accept(pending.id, value);
      return "accepted";
    },
  };
}
