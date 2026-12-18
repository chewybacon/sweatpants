import {
  claimNextInvocation,
  observeDeferred,
  putMailbox,
  resolveDeferred,
  resolveExchange,
  takeMailbox,
  type DeferredObserverRef,
  type DeferredResolverRef,
  type ExchangeReplyRef,
  type InvocationAttemptGrant,
  type InvocationQueueEntry,
  type MailboxReceiverRef,
  type MailboxSenderRef,
} from "@sweatpan.ts/durable/stdlib";
import { createCellGuest, type CellStore } from "@sweatpan.ts/durable/cells";

declare const resolver: DeferredResolverRef<string>;
declare const observer: DeferredObserverRef<string>;

// Resolver cannot observe; observer cannot resolve.
resolveDeferred(resolver, "ok");
observeDeferred(observer);
// @ts-expect-error observer ref is not a resolver ref
resolveDeferred(observer, "nope");
// @ts-expect-error resolver ref is not an observer ref
observeDeferred(resolver);
// @ts-expect-error wrong value type
resolveDeferred(resolver, 123);

declare const sender: MailboxSenderRef<number>;
declare const receiver: MailboxReceiverRef<number>;

putMailbox(sender, 1);
takeMailbox(receiver);
// @ts-expect-error receiver cannot put
putMailbox(receiver, 1);
// @ts-expect-error sender cannot take
takeMailbox(sender);

// Same wire and resolved type allows omitting resolve.
declare const simpleReply: ExchangeReplyRef<{ code: string }, "declined">;
resolveExchange(simpleReply, { ok: true, value: { code: "2B" } }, { equals: Object.is });
// @ts-expect-error wrong failure union member
resolveExchange(simpleReply, { ok: false, error: "other" }, { equals: Object.is });

// Distinct wire vs resolved type REQUIRES a resolve transformer returning R.
declare const transformedReply: ExchangeReplyRef<
  { code: string },
  "declined",
  { route: string; code: string }
>;
// @ts-expect-error missing resolve transformer when W !== R
resolveExchange(transformedReply, { ok: true, value: { code: "2B" } }, { equals: Object.is });
resolveExchange(
  transformedReply,
  { ok: true, value: { code: "2B" } },
  {
    equals: Object.is,
    resolve: (raw) => (raw.ok ? { ok: true, value: { route: "SEA", code: raw.value.code } } : raw),
  },
);

// claimNextInvocation runs only on a CellStore (fresh host transaction), never inside cells.atomic().
declare const store: CellStore;
declare const queue: MailboxReceiverRef<InvocationQueueEntry<string>>;
createCellGuest(function* (cells) {
  // @ts-expect-error claimNextInvocation cannot be passed to replayable cells.atomic()
  yield* cells.atomic(() => claimNextInvocation(store, queue));
});

// Widening a transformed reply ref (where R extends W) to a wire-only ref MUST fail!
// @ts-expect-error R is invariant; cannot widen away transformed resolved type
const widenedCheck: ExchangeReplyRef<{ code: string }, "declined"> = transformedReply;
void widenedCheck;

// Generator delegation MUST fail directly at cells.atomic(...)!
createCellGuest(function* (cells) {
  // @ts-expect-error fresh transaction result cannot be returned from replayable cells.atomic()
  yield* cells.atomic(function* () {
    return yield* claimNextInvocation(store, queue);
  });
});

// Returning an already-issued InvocationAttemptGrant (directly OR wrapped in an object/array) MUST fail!
declare const existingGrant: InvocationAttemptGrant<string>;
createCellGuest(function* (cells) {
  // @ts-expect-error InvocationAttemptGrant cannot be returned from replayable cells.atomic()
  yield* cells.atomic(function* () {
    return existingGrant;
  });
  // @ts-expect-error wrapped InvocationAttemptGrant cannot be returned from replayable cells.atomic()
  yield* cells.atomic(function* () {
    return { grant: existingGrant };
  });
  // @ts-expect-error array-wrapped InvocationAttemptGrant cannot be returned from replayable cells.atomic()
  yield* cells.atomic(function* () {
    return [existingGrant];
  });
});
