import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Operation, Outcome } from "@standard-durability/core";
import {
  TransactionDomainError,
  retry,
  createCellGuest,
  orElse,
  runCellExecution,
  stepCellExecution,
  type CellRef,
  type CellStore,
} from "@sweatpan.ts/durable/cells";
import {
  MAILBOX_CLOSED_CODE,
  MailboxClosedError,
  claimNextInvocation,
  closeMailbox,
  createDeferred,
  createMailbox,
  exchange,
  invokeExternal,
  observeDeferred,
  peekMailbox,
  putMailbox,
  readInvocationDelivery,
  resolveDeferred,
  resolveExchange,
  settleInvocation,
  submitExchange,
  submitInvocation,
  takeMailbox,
  takeMailboxOrClosed,
  type DeferredObserverRef,
  type DeferredResolverRef,
  type ExchangePublication,
  type InvocationAttemptGrant,
  type InvocationQueueEntry,
  type MailboxReceiverRef,
  type MailboxSenderRef,
} from "@sweatpan.ts/durable/stdlib";
import { createRuntime as createEffectRuntime } from "@sweatpan.ts/runtime-effect";
import { createRuntime as createEffectionRuntime } from "@sweatpan.ts/runtime-effection";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { Serializer } from "@sweatpan.ts/storage";
import { createMemoryCellStore } from "@sweatpan.ts/storage-memory/cells";
import { createSqliteCellStore } from "@sweatpan.ts/storage-sqlite/cells";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { forEachRuntime } from "../runtime/assembly.ts";

function runOp<T, Y>(runtime: Runtime<Y>, op: Operation<T, Y>): Promise<T> {
  return runtime.start(() => op).result;
}

const jsonSerializer: Serializer = {
  format: "json:1",
  encode: (value) => new TextEncoder().encode(JSON.stringify(value)),
  decode: (bytes) => JSON.parse(new TextDecoder().decode(bytes)),
};

interface StoreDriver {
  readonly name: string;
  create(): CellStore;
}

const stores: readonly StoreDriver[] = [
  {
    name: "memory",
    create: () => createMemoryCellStore({ equals: isDeepStrictEqual }),
  },
  {
    name: "sqlite",
    create: () => {
      const db = new DatabaseSync(":memory:");
      onTestFinished(() => db.close());
      return createSqliteCellStore({
        connection: createNodeSqliteConnection(db),
        serialization: {
          *resolve() {
            return v8Serializer;
          },
        },
        equals: isDeepStrictEqual,
      });
    },
  },
];

async function allocateMailbox<T, Y>(
  runtime: Runtime<Y>,
  store: CellStore,
  initial: readonly T[] = [],
) {
  const cell = await runOp(
    runtime,
    store.allocate<{ readonly items: readonly T[]; readonly closed: boolean }>({
      items: [...initial],
      closed: false,
    }),
  );
  const sender: MailboxSenderRef<T> = Object.freeze({
    role: "mailbox-sender" as const,
    ref: cell.ref,
  });
  const receiver: MailboxReceiverRef<T> = Object.freeze({
    role: "mailbox-receiver" as const,
    ref: cell.ref,
  });
  return { ref: cell.ref, sender, receiver };
}

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  for (const driver of stores) {
    describe(`${runtime.name} + ${driver.name}: durable stdlib composed on cells`, () => {
      it("deferred enforces single winner, separates resolver/observer, and fences immediately on cancellation", async () => {
        const store = driver.create();
        const published = await runOp(
          runtime,
          store.allocate<{
            resolver: DeferredResolverRef<string>;
            observer: DeferredObserverRef<string>;
          } | null>(null),
        );

        const acquireOwner = () =>
          createCellGuest(function* (cells) {
            const reply = yield* createDeferred<string>(cells);
            yield* cells.write(published, {
              resolver: reply.resolver,
              observer: reply.observer,
            });
            return yield* cells.atomic(() => reply.receive(), "wait-seat");
          });

        await runOp(runtime, store.admit("def-1", "deferred/1", null));
        const parked = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "def-1",
            program: "deferred/1",
            acquire: function* () {
              return acquireOwner();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(parked.status).toBe("waiting");

        const refs = await runOp(
          runtime,
          store.transact(() => published.read()),
        );
        const { resolver, observer } = (
          refs as {
            status: "committed";
            value: {
              resolver: DeferredResolverRef<string>;
              observer: DeferredObserverRef<string>;
            };
          }
        ).value;

        const first = await runOp(
          runtime,
          store.transact(() => resolveDeferred(resolver, "12A")),
        );
        expect(first).toEqual({ status: "committed", value: "resolved", woke: ["def-1"] });

        const second = await runOp(
          runtime,
          store.transact(() => resolveDeferred(resolver, "99Z")),
        );
        expect(second).toEqual({ status: "committed", value: "already-resolved", woke: [] });

        const observed = await runOp(
          runtime,
          store.transact(() => observeDeferred(observer)),
        );
        expect(observed).toEqual({
          status: "committed",
          value: { status: "resolved", value: "12A" },
          woke: [],
        });

        const done = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "def-1",
            program: "deferred/1",
            acquire: function* () {
              return acquireOwner();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(done).toEqual({ status: "completed", value: "12A" });

        expect(
          await runOp(
            runtime,
            store.transact(() => resolveDeferred(resolver, "12A")),
          ),
        ).toEqual({ status: "committed", value: "closed", woke: [] });
        expect(
          await runOp(
            runtime,
            store.transact(() => observeDeferred(observer)),
          ),
        ).toEqual({
          status: "committed",
          value: { status: "closed" },
          woke: [],
        });
      });

      it("mailbox preserves FIFO, supports peek, drains after logical close, and makes take() closure catchable across replay", async () => {
        const store = driver.create();
        const boxA = await allocateMailbox<string, Y>(runtime, store, ["Tokyo", "Osaka"]);
        const boxB = await allocateMailbox<string, Y>(runtime, store);

        const acquire = () =>
          createCellGuest(function* (cells) {
            const local = yield* createMailbox<string>(cells);
            const peekedBefore = yield* cells.atomic(() => peekMailbox(boxA.receiver), "peek-a");
            const moved = yield* cells.atomic(function* () {
              const first = yield* takeMailbox(boxA.receiver);
              yield* putMailbox(boxB.sender, first);
              yield* local.put(first);
              return first;
            }, "forward-one");

            const pair = yield* cells.atomic(
              () =>
                orElse(
                  function* () {
                    const a = yield* takeMailbox(boxA.receiver);
                    const b = yield* takeMailbox(boxB.receiver);
                    return `${a}+${b}`;
                  },
                  function* () {
                    return yield* takeMailbox(boxB.receiver);
                  },
                ),
              "atomic-pair",
            );

            yield* cells.atomic(() => local.close(), "close-local");
            const rejected = yield* cells.atomic(() => local.put("late"), "late-put");
            const peekedLocal = yield* cells.atomic(() => local.peek(), "peek-local");
            const drained = yield* cells.atomic(() => local.takeOrClosed(), "drain-1");
            const ended = yield* cells.atomic(() => local.takeOrClosed(), "drain-2");

            // Taking from a drained logically-closed mailbox throws a replayable MailboxClosedError
            // that the guest can catch cleanly (rather than stranding the execution).
            let caughtTake = "";
            try {
              yield* cells.atomic(() => local.take(), "take-closed");
            } catch (error) {
              if (error instanceof MailboxClosedError && error.code === MAILBOX_CLOSED_CODE) {
                caughtTake = error.code;
              } else {
                throw error;
              }
            }

            return { peekedBefore, moved, pair, rejected, peekedLocal, drained, ended, caughtTake };
          });

        await runOp(runtime, store.admit("mb-1", "mailbox/1", null));
        const result = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "mb-1",
            program: "mailbox/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(result).toEqual({
          status: "completed",
          value: {
            peekedBefore: "Tokyo",
            moved: "Tokyo",
            pair: "Osaka+Tokyo",
            rejected: "closed",
            peekedLocal: "Tokyo",
            drained: { status: "item", value: "Tokyo" },
            ended: { status: "closed" },
            caughtTake: MAILBOX_CLOSED_CODE,
          },
        });

        // External logical close wakes parked consumers waiting in takeMailboxOrClosed.
        const stream = await allocateMailbox<string, Y>(runtime, store);
        const acquireDrainer = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(() => takeMailboxOrClosed(stream.receiver), "wait-stream");
          });
        await runOp(runtime, store.admit("mb-2", "drain/1", null));
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "mb-2",
            program: "drain/1",
            acquire: function* () {
              return acquireDrainer();
            },
            equals: isDeepStrictEqual,
          }),
        );
        const closed = await runOp(
          runtime,
          store.transact(() => closeMailbox(stream.sender)),
        );
        expect(closed).toEqual({ status: "committed", value: undefined, woke: ["mb-2"] });

        const drained = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "mb-2",
            program: "drain/1",
            acquire: function* () {
              return acquireDrainer();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(drained).toEqual({ status: "completed", value: { status: "closed" } });
      });

      it("exchange retains duplicate receipts & conflict checks even AFTER owner completes and releases the cell", async () => {
        const store = driver.create();
        type SeatReply = { readonly code: string };
        type SeatResolved = { readonly route: string; readonly code: string };
        const seatInbox = await allocateMailbox<
          ExchangePublication<{ route: string }, SeatReply, "declined", SeatResolved>,
          Y
        >(runtime, store);
        const quoteInbox = await allocateMailbox<
          ExchangePublication<{ route: string }, number, "unavailable">,
          Y
        >(runtime, store);

        const acquireBooking = () =>
          createCellGuest(function* (cells) {
            const seat = yield* submitExchange<
              { route: string },
              SeatReply,
              SeatResolved,
              "declined"
            >(cells, seatInbox.sender, "choose-seat", { route: "SEA" });

            const quote = yield* exchange<{ route: string }, number, number, "unavailable">(
              cells,
              quoteInbox.sender,
              "insurance-quote",
              { route: "SEA" },
            );
            const selected = yield* cells.atomic(() => seat.observe(), "observe-seat");
            return { quote, selected };
          });

        await runOp(runtime, store.admit("ex-1", "booking-ex/1", null));
        const parkedOnQuote = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "ex-1",
            program: "booking-ex/1",
            acquire: function* () {
              return acquireBooking();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(parkedOnQuote.status).toBe("waiting");

        const seatPubTx = await runOp(
          runtime,
          store.transact(() => takeMailbox(seatInbox.receiver)),
        );
        const seatPub = (
          seatPubTx as {
            status: "committed";
            value: ExchangePublication<{ route: string }, SeatReply, "declined", SeatResolved>;
          }
        ).value;

        const resolveSeat = (raw: Outcome<SeatReply, "declined">) =>
          resolveExchange(seatPub.replyTo, raw, {
            equals: isDeepStrictEqual,
            resolve: (outcome) =>
              outcome.ok
                ? {
                    ok: true,
                    value: {
                      route: seatPub.input.route,
                      code: outcome.value.code.toUpperCase(),
                    },
                  }
                : outcome,
          });

        // Resolve seat BEFORE quote settles; does not wake ex-1.
        const firstReply = await runOp(
          runtime,
          store.transact(() => resolveSeat({ ok: true, value: { code: "2b" } })),
        );
        expect(firstReply).toEqual({
          status: "committed",
          value: { status: "accepted", receipt: `receipt:${seatPub.id}`, duplicate: false },
          woke: [],
        });

        // Resolve quote → completes ex-1 and closes both exchange cells!
        const quotePubTx = await runOp(
          runtime,
          store.transact(() => takeMailbox(quoteInbox.receiver)),
        );
        const quotePub = (
          quotePubTx as {
            status: "committed";
            value: ExchangePublication<{ route: string }, number, "unavailable">;
          }
        ).value;
        await runOp(
          runtime,
          store.transact(() =>
            resolveExchange(
              quotePub.replyTo,
              { ok: true, value: 42 },
              { equals: isDeepStrictEqual },
            ),
          ),
        );

        const completed = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "ex-1",
            program: "booking-ex/1",
            acquire: function* () {
              return acquireBooking();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(completed).toEqual({
          status: "completed",
          value: {
            quote: { ok: true, value: 42 },
            selected: { ok: true, value: { route: "SEA", code: "2B" } },
          },
        });

        // AFTER completion and cell release:
        // Exact duplicate retry MUST STILL recover its receipt!
        const postReleaseDup = await runOp(
          runtime,
          store.transact(() => resolveSeat({ ok: true, value: { code: "2b" } })),
        );
        expect(postReleaseDup).toEqual({
          status: "committed",
          value: { status: "accepted", receipt: `receipt:${seatPub.id}`, duplicate: true },
          woke: [],
        });

        // Conflicting reply AFTER release MUST report conflict, not silently say "closed".
        const postReleaseConflict = await runOp(
          runtime,
          store.transact(() => resolveSeat({ ok: true, value: { code: "9c" } })),
        );
        expect(postReleaseConflict).toEqual({
          status: "committed",
          value: { status: "conflict", reason: "conflicting-outcome" },
          woke: [],
        });
      });

      it("fences exchange immediately when store.cancel commits, before cleanup runs", async () => {
        const store = driver.create();
        const inbox = await allocateMailbox<
          ExchangePublication<{ route: string }, string, "declined">,
          Y
        >(runtime, store);

        const acquire = () =>
          createCellGuest(function* (cells) {
            return yield* exchange<{ route: string }, string, string, "declined">(
              cells,
              inbox.sender,
              "approval",
              { route: "OSAKA" },
            );
          });

        await runOp(runtime, store.admit("ex-fence", "ex-fence/1", null));
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "ex-fence",
            program: "ex-fence/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );

        const pubTx = await runOp(
          runtime,
          store.transact(() => takeMailbox(inbox.receiver)),
        );
        const pub = (
          pubTx as {
            status: "committed";
            value: ExchangePublication<{ route: string }, string, "declined">;
          }
        ).value;

        // Cancel commits — WITHOUT advancing cleanup yet!
        await runOp(runtime, store.cancel("ex-fence", "withdrawn"));

        // Reply arriving BEFORE cleanup runs must ALREADY fail closed due to transactional fencing!
        const fenced = await runOp(
          runtime,
          store.transact(() =>
            resolveExchange(
              pub.replyTo,
              { ok: true, value: "approved" },
              { equals: isDeepStrictEqual },
            ),
          ),
        );
        expect(fenced).toEqual({ status: "committed", value: { status: "closed" }, woke: [] });

        // Advancing drains cleanup to cancelled.
        const cancelled = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "ex-fence",
            program: "ex-fence/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(cancelled).toEqual({ status: "cancelled", reason: "withdrawn" });
      });

      it("invocation verifies full grant binding, blocks cross-wired refs, retains post-release receipts, fences immediately on cancel, and rejects altered replay input", async () => {
        const store = driver.create();
        const queue = await allocateMailbox<InvocationQueueEntry<{ route: string }>, Y>(
          runtime,
          store,
        );

        // 1. Two concurrent invocations A & B: verify cross-wiring A's delivery with B's result is rejected!
        const acquireRoute = (route: string) =>
          createCellGuest(function* (cells) {
            return yield* invokeExternal<{ route: string }, string, "expired">(
              cells,
              queue.sender,
              "issue-ticket",
              { route },
            );
          });

        await runOp(runtime, store.admit("inv-a", "inv/1", "SEA"));
        await runOp(runtime, store.admit("inv-b", "inv/1", "PDX"));
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "inv-a",
            program: "inv/1",
            acquire: function* (input) {
              return acquireRoute(input as string);
            },
            equals: isDeepStrictEqual,
          }),
        );
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "inv-b",
            program: "inv/1",
            acquire: function* (input) {
              return acquireRoute(input as string);
            },
            equals: isDeepStrictEqual,
          }),
        );

        const claimA = await runOp(runtime, claimNextInvocation(store, queue.receiver));
        const claimB = await runOp(runtime, claimNextInvocation(store, queue.receiver));
        expect(claimA.status).toBe("committed");
        expect(claimB.status).toBe("committed");
        const grantA = (
          claimA as { status: "committed"; value: InvocationAttemptGrant<{ route: string }> }
        ).value;
        const grantB = (
          claimB as { status: "committed"; value: InvocationAttemptGrant<{ route: string }> }
        ).value;
        expect((claimA as { woke: readonly string[] }).woke).toEqual([]);
        expect((claimB as { woke: readonly string[] }).woke).toEqual([]);

        // Cross-wired grant (A's deliveryRef + B's resultRef) MUST be rejected!
        const crossWired = await runOp(
          runtime,
          store.transact(() =>
            settleInvocation(
              { ...grantA, resultRef: grantB.resultRef },
              { ok: true, value: "HIJACKED" },
              { equals: isDeepStrictEqual },
            ),
          ),
        );
        expect(crossWired).toEqual({
          status: "committed",
          value: { status: "rejected", reason: "grant-mismatch" },
          woke: [],
        });

        // Forged input on grantA MUST be rejected!
        const forgedInput = await runOp(
          runtime,
          store.transact(() =>
            settleInvocation(
              { ...grantA, input: { route: "TOKYO" } },
              { ok: true, value: "WRONG" },
              { equals: isDeepStrictEqual },
            ),
          ),
        );
        expect(forgedInput).toEqual({
          status: "committed",
          value: { status: "rejected", reason: "grant-mismatch" },
          woke: [],
        });

        // Legitimately settle grantA → wakes ONLY inv-a, completes inv-a, closes A's cells.
        const settledA = await runOp(
          runtime,
          store.transact(() =>
            settleInvocation(grantA, { ok: true, value: "TKT-SEA" }, { equals: isDeepStrictEqual }),
          ),
        );
        expect(settledA).toEqual({
          status: "committed",
          value: { status: "settled", receipt: `attempt:${grantA.id}:1`, duplicate: false },
          woke: ["inv-a"],
        });

        // Replay divergence check: changing destination input during replay MUST be rejected!
        await expect(
          runOp(
            runtime,
            stepCellExecution(runtime.composition, store, {
              id: "inv-a",
              program: "inv/1",
              acquire: function* () {
                return acquireRoute("TOKYO"); // diverged from admitted "SEA"
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ).rejects.toThrow("Replay request mismatch");

        // Proper replay completes inv-a cleanly.
        const finishedA = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "inv-a",
            program: "inv/1",
            acquire: function* (input) {
              return acquireRoute(input as string);
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(finishedA).toEqual({ status: "completed", value: { ok: true, value: "TKT-SEA" } });

        // AFTER inv-a completes and closes its cells:
        // Exact duplicate re-settlement STILL recovers the exact receipt!
        const postReleaseDup = await runOp(
          runtime,
          store.transact(() =>
            settleInvocation(grantA, { ok: true, value: "TKT-SEA" }, { equals: isDeepStrictEqual }),
          ),
        );
        expect(postReleaseDup).toEqual({
          status: "committed",
          value: { status: "settled", receipt: `attempt:${grantA.id}:1`, duplicate: true },
          woke: [],
        });

        // Conflicting re-settlement after release is rejected as conflicting-outcome.
        const postReleaseConflict = await runOp(
          runtime,
          store.transact(() =>
            settleInvocation(
              grantA,
              { ok: true, value: "TKT-OTHER" },
              { equals: isDeepStrictEqual },
            ),
          ),
        );
        expect(postReleaseConflict).toEqual({
          status: "committed",
          value: { status: "rejected", reason: "conflicting-outcome" },
          woke: [],
        });

        // 2. Immediate fencing on cancel:
        // Cancel inv-b while grantB is in-flight — WITHOUT running cleanup yet!
        await runOp(runtime, store.cancel("inv-b", "aborted-in-flight"));

        // Settling grantB BEFORE cleanup runs must ALREADY be rejected as "closed"!
        const fencedSettle = await runOp(
          runtime,
          store.transact(() =>
            settleInvocation(grantB, { ok: true, value: "TKT-PDX" }, { equals: isDeepStrictEqual }),
          ),
        );
        expect(fencedSettle).toEqual({
          status: "committed",
          value: { status: "rejected", reason: "closed" },
          woke: [],
        });

        // 3. Cancel immediately after enqueue (before observe, before cleanup):
        // A dispatcher calling claimNextInvocation MUST NOT obtain a grant for the cancelled work!
        const acquireStepwise = () =>
          createCellGuest(function* (cells) {
            const pending = yield* submitInvocation<{ route: string }, string, "expired">(
              cells,
              queue.sender,
              "issue-ticket",
              { route: "OSAKA" },
            );
            return yield* cells.atomic(() => pending.observe(), "observe-osaka", {
              id: pending.id,
            });
          });

        await runOp(runtime, store.admit("inv-c", "inv-c/1", null));
        // Step 0: alloc result, Step 1: alloc delivery, Step 2: enqueue into queue.
        for (let s = 0; s < 3; s++) {
          const step = await runOp(
            runtime,
            stepCellExecution(runtime.composition, store, {
              id: "inv-c",
              program: "inv-c/1",
              acquire: function* () {
                return acquireStepwise();
              },
              equals: isDeepStrictEqual,
            }),
          );
          expect(step).toEqual({ status: "accepted", sequence: s });
        }

        // Cancel RIGHT AFTER enqueue (pending is undefined, eligible state!).
        await runOp(runtime, store.cancel("inv-c", "cancelled-right-after-enqueue"));

        // Dispatcher tries to claim: entry is fenced, so claim returns undefined (no grant minted)!
        const blockedClaim = await runOp(runtime, claimNextInvocation(store, queue.receiver));
        expect(blockedClaim).toEqual({ status: "committed", value: undefined, woke: [] });

        // Advancing inv-c drains cleanup cleanly and closes both cells.
        const invCCancelled = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "inv-c",
            program: "inv-c/1",
            acquire: function* () {
              return acquireStepwise();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(invCCancelled).toEqual({
          status: "cancelled",
          reason: "cancelled-right-after-enqueue",
        });

        // Verify delivery cell of cancelled inv-b is closed after cleanup drains too.
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "inv-b",
            program: "inv/1",
            acquire: function* (input) {
              return acquireRoute(input as string);
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(
          await runOp(
            runtime,
            store.transact(() => readInvocationDelivery(grantB.deliveryRef)),
          ),
        ).toEqual({ status: "committed", value: "closed", woke: [] });
      });

      it("preserves critical-region exchange when cancelled between decisions, then fences body resources once critical mask exits into cleanup", async () => {
        const store = driver.create();
        const exInbox = await allocateMailbox<
          ExchangePublication<{ route: string }, string, "declined">,
          Y
        >(runtime, store);

        // P0 #1: Cancel inside scope.critical() right AFTER submitExchange commits, BEFORE observe parks!
        const acquireCriticalExchange = () =>
          createCellGuest(function* (cells, scope) {
            return yield* scope.critical(function* () {
              const pending = yield* submitExchange<{ route: string }, string, string, "declined">(
                cells,
                exInbox.sender,
                "critical-approve",
                { route: "SEA" },
              );
              return yield* cells.atomic(() => pending.observe(), "observe-critical", {
                id: pending.id,
              });
            });
          });

        await runOp(runtime, store.admit("crit-ex", "crit-ex/1", null));
        for (let i = 0; i < 2; i++) {
          const st = await runOp(
            runtime,
            stepCellExecution(runtime.composition, store, {
              id: "crit-ex",
              program: "crit-ex/1",
              acquire: function* () {
                return acquireCriticalExchange();
              },
              equals: isDeepStrictEqual,
            }),
          );
          expect(st).toEqual({ status: "accepted", sequence: i });
        }

        // Cancel between accepted decisions while inside scope.critical()!
        await runOp(runtime, store.cancel("crit-ex", "cancel-during-critical"));

        // Reply MUST STILL BE ACCEPTED because the exchange belongs to the active critical region!
        const pubTx = await runOp(
          runtime,
          store.transact(() => takeMailbox(exInbox.receiver)),
        );
        const pub = (
          pubTx as {
            status: "committed";
            value: ExchangePublication<{ route: string }, string, "declined">;
          }
        ).value;
        const reply = await runOp(
          runtime,
          store.transact(() =>
            resolveExchange(
              pub.replyTo,
              { ok: true, value: "approved" },
              { equals: isDeepStrictEqual },
            ),
          ),
        );
        expect(reply).toEqual({
          status: "committed",
          value: { status: "accepted", receipt: `receipt:${pub.id}`, duplicate: false },
          woke: [],
        });

        const critDone = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "crit-ex",
            program: "crit-ex/1",
            acquire: function* () {
              return acquireCriticalExchange();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(critDone).toEqual({ status: "cancelled", reason: "cancel-during-critical" });

        // P0 #2: Submit an invocation in the body, enter a critical wait, cancel, exit critical
        // into suspended cleanup -> body invocation MUST be fenced once critical mask exits!
        const invQueue = await allocateMailbox<InvocationQueueEntry<{ route: string }>, Y>(
          runtime,
          store,
        );
        const critGate = await runOp(runtime, store.allocate<boolean>(false));
        const cleanupGate = await runOp(runtime, store.allocate<boolean>(false));

        const acquireExitMask = () =>
          createCellGuest(function* (cells, scope) {
            yield* scope.ensure(function* () {
              yield* cells.atomic(function* () {
                if (!(yield* cleanupGate.read())) {
                  return yield* retry();
                }
              }, "wait-cleanup-gate");
            });
            const pending = yield* submitInvocation<{ route: string }, string, "expired">(
              cells,
              invQueue.sender,
              "issue-ticket",
              { route: "OSAKA" },
            );
            yield* scope.critical(function* () {
              yield* cells.atomic(function* () {
                if (!(yield* critGate.read())) {
                  return yield* retry();
                }
              }, "wait-crit-gate");
            });
            return yield* cells.atomic(() => pending.observe(), "observe-after-crit");
          });

        await runOp(runtime, store.admit("mask-exit", "mask-exit/1", null));
        const parkedInCrit = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "mask-exit",
            program: "mask-exit/1",
            acquire: function* () {
              return acquireExitMask();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(parkedInCrit).toEqual({ status: "waiting", interests: [critGate.ref.id] });

        await runOp(runtime, store.cancel("mask-exit", "abort-after-critical"));
        await runOp(
          runtime,
          store.transact(() => critGate.write(true)),
        );

        const parkedInCleanup = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "mask-exit",
            program: "mask-exit/1",
            acquire: function* () {
              return acquireExitMask();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(parkedInCleanup).toEqual({ status: "waiting", interests: [cleanupGate.ref.id] });

        // While parked in cleanup (critical mask has exited!), dispatcher MUST NOT obtain a grant!
        const blocked = await runOp(runtime, claimNextInvocation(store, invQueue.receiver));
        expect(blocked).toEqual({ status: "committed", value: undefined, woke: [] });

        await runOp(
          runtime,
          store.transact(() => cleanupGate.write(true)),
        );
        const finalRes = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "mask-exit",
            program: "mask-exit/1",
            acquire: function* () {
              return acquireExitMask();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(finalRes).toEqual({ status: "cancelled", reason: "abort-after-critical" });
      });

      it("builds claim grants from authoritative delivery state (ignoring altered queue payloads) and rejects puts to cancelled mailbox owners", async () => {
        const store = driver.create();
        const queue = await allocateMailbox<InvocationQueueEntry<{ route: string }>, Y>(
          runtime,
          store,
        );

        const acquire = () =>
          createCellGuest(function* (cells) {
            return yield* invokeExternal<{ route: string }, string, "expired">(
              cells,
              queue.sender,
              "issue-ticket",
              { route: "SEA" },
            );
          });

        await runOp(runtime, store.admit("tamper-1", "tamper/1", null));
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "tamper-1",
            program: "tamper/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );

        await runOp(
          runtime,
          store.transact(function* () {
            const orig = yield* takeMailbox(queue.receiver);
            yield* putMailbox(queue.sender, {
              ...orig,
              effect: "forged-effect",
              input: { route: "FORGED" },
            });
          }),
        );

        const claimed = await runOp(runtime, claimNextInvocation(store, queue.receiver));
        expect(claimed.status).toBe("committed");
        const grant = (
          claimed as { status: "committed"; value: InvocationAttemptGrant<{ route: string }> }
        ).value;
        expect(grant.effect).toBe("issue-ticket");
        expect(grant.input).toEqual({ route: "SEA" });

        // Regression for P0 #3: even an already-issued grant wrapped in an object MUST be
        // rejected at runtime if a guest tries to smuggle it into accepted history or a cell!
        const acquireSmuggle = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(function* () {
              const hidden: unknown = { grant };
              return hidden;
            }, "smuggle-grant");
          });
        await runOp(runtime, store.admit("smuggle-1", "smuggle/1", null));
        await expect(
          runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id: "smuggle-1",
              program: "smuggle/1",
              acquire: function* () {
                return acquireSmuggle();
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ).rejects.toThrow("Fresh physical authority cannot be persisted");
        // Verify nothing entered accepted history for smuggle-1!
        expect((await runOp(runtime, store.readExecution("smuggle-1")))?.frontier.position).toBe(0);

        // Bypass 1: TransactionDomainError.detail containing a grant MUST be rejected before cloning!
        const acquireErrorDetail = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(function* () {
              throw new TransactionDomainError("leak", "attempt", { grant });
            }, "smuggle-error");
          });
        await runOp(runtime, store.admit("smuggle-err", "smuggle-err/1", null));
        await expect(
          runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id: "smuggle-err",
              program: "smuggle-err/1",
              acquire: function* () {
                return acquireErrorDetail();
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ).rejects.toThrow("Fresh physical authority cannot be persisted");
        expect((await runOp(runtime, store.readExecution("smuggle-err")))?.frontier.position).toBe(
          0,
        );

        // Bypass 2: Request evidence containing a grant during retry or cancellation MUST be rejected!
        const holdCell = await runOp(runtime, store.allocate<boolean>(false));
        const acquireEvidenceLeak = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(
              function* () {
                if (!(yield* holdCell.read())) {
                  return yield* retry();
                }
                return "ok";
              },
              "smuggle-evidence",
              { grant },
            );
          });
        await runOp(runtime, store.admit("smuggle-ev", "smuggle-ev/1", null));
        await expect(
          runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id: "smuggle-ev",
              program: "smuggle-ev/1",
              acquire: function* () {
                return acquireEvidenceLeak();
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ).rejects.toThrow("Fresh physical authority cannot be persisted");

        // Bypass 3: Returning an existing grant through store.transact MUST NOT strip its marker!
        await expect(
          runOp(
            runtime,
            store.transact(function* () {
              return { grant };
            }),
          ),
        ).rejects.toThrow("Fresh physical authority cannot be persisted");

        // Bypass 4: Non-enumerable Error.cause carrying a grant MUST be rejected across all paths!
        const errorWithGrant = new Error("attempt", { cause: grant });
        await expect(
          runOp(
            runtime,
            store.transact(function* () {
              return errorWithGrant;
            }),
          ),
        ).rejects.toThrow("Fresh physical authority cannot be persisted");

        const acquireCauseDetail = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(function* () {
              throw new TransactionDomainError("leak-cause", "attempt", errorWithGrant);
            }, "smuggle-cause-error");
          });
        await runOp(runtime, store.admit("smuggle-cause-err", "smuggle-cause-err/1", null));
        await expect(
          runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id: "smuggle-cause-err",
              program: "smuggle-cause-err/1",
              acquire: function* () {
                return acquireCauseDetail();
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ).rejects.toThrow("Fresh physical authority cannot be persisted");

        const acquireCauseEvidence = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(
              function* () {
                if (!(yield* holdCell.read())) {
                  return yield* retry();
                }
                return "ok";
              },
              "smuggle-cause-evidence",
              errorWithGrant,
            );
          });
        await runOp(runtime, store.admit("smuggle-cause-ev", "smuggle-cause-ev/1", null));
        await expect(
          runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id: "smuggle-cause-ev",
              program: "smuggle-cause-ev/1",
              acquire: function* () {
                return acquireCauseEvidence();
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ).rejects.toThrow("Fresh physical authority cannot be persisted");

        const settled = await runOp(
          runtime,
          store.transact(() =>
            settleInvocation(grant, { ok: true, value: "TKT-AUTH" }, { equals: isDeepStrictEqual }),
          ),
        );
        expect(settled).toEqual({
          status: "committed",
          value: { status: "settled", receipt: `attempt:${grant.id}:1`, duplicate: false },
          woke: ["tamper-1"],
        });

        const publishedSender = await runOp(
          runtime,
          store.allocate<MailboxSenderRef<string> | null>(null),
        );
        const acquireMailboxOwner = () =>
          createCellGuest(function* (cells) {
            const box = yield* createMailbox<string>(cells);
            yield* cells.write(publishedSender, box.sender);
            return yield* cells.atomic(() => box.take(), "wait-msg");
          });

        await runOp(runtime, store.admit("mb-owner", "mb-owner/1", null));
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "mb-owner",
            program: "mb-owner/1",
            acquire: function* () {
              return acquireMailboxOwner();
            },
            equals: isDeepStrictEqual,
          }),
        );

        const senderTx = await runOp(
          runtime,
          store.transact(() => publishedSender.read()),
        );
        const sender = (senderTx as { status: "committed"; value: MailboxSenderRef<string> }).value;

        await runOp(runtime, store.cancel("mb-owner", "owner-cancelled"));
        const putAfterCancel = await runOp(
          runtime,
          store.transact(() => putMailbox(sender, "orphan-message")),
        );
        expect(putAfterCancel).toEqual({ status: "committed", value: "closed", woke: [] });
      });
    });
  }
});

describe("stdlib cross-runtime SQLite reopen and JSON serializer compatibility", () => {
  it("replays exchange cleanly with a JSON serializer and survives SQLite reopen across Effect and Effection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sweatpants-stdlib-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "stdlib.sqlite");

    const openStore = () => {
      const db = new DatabaseSync(file);
      const store = createSqliteCellStore({
        connection: createNodeSqliteConnection(db),
        serialization: {
          *resolve() {
            return jsonSerializer;
          },
        },
        equals: isDeepStrictEqual,
      });
      return { db, store };
    };

    const effect = createEffectRuntime();
    const effection = createEffectionRuntime();

    let inboxRef: CellRef;
    let replyTo: ExchangePublication<{ route: string }, string, "declined">["replyTo"];

    // Verify missing execution read returns undefined cleanly under JSON serializer!
    {
      const { db, store } = openStore();
      expect(await runOp(effect, store.readExecution("does-not-exist"))).toBeUndefined();
      db.close();
    }

    // Process 1 (Effect, JSON serializer): submit exchange and park.
    {
      const { db, store } = openStore();
      const inbox = await allocateMailbox<
        ExchangePublication<{ route: string }, string, "declined">,
        typeof effect extends Runtime<infer Y> ? Y : never
      >(effect, store);
      inboxRef = inbox.ref;

      const acquire = () =>
        createCellGuest(function* (cells) {
          return yield* exchange<{ route: string }, string, string, "declined">(
            cells,
            { role: "mailbox-sender", ref: inboxRef },
            "approve",
            { route: "OSAKA" },
          );
        });

      await runOp(effect, store.admit("json-ex", "json-ex/1", null));
      const parked = await runOp(
        effect,
        runCellExecution(effect.composition, store, {
          id: "json-ex",
          program: "json-ex/1",
          acquire: function* () {
            return acquire();
          },
          equals: isDeepStrictEqual,
        }),
      );
      expect(parked.status).toBe("waiting");

      const pubTx = await runOp(
        effect,
        store.transact(() => takeMailbox(inbox.receiver)),
      );
      replyTo = (
        pubTx as {
          status: "committed";
          value: ExchangePublication<{ route: string }, string, "declined">;
        }
      ).value.replyTo;
      db.close();
    }

    // Process 2 (Effection, JSON serializer): resolve, complete, and verify post-release duplicate receipt!
    {
      const { db, store } = openStore();
      const resolved = await runOp(
        effection,
        store.transact(() =>
          resolveExchange(replyTo, { ok: true, value: "yes" }, { equals: isDeepStrictEqual }),
        ),
      );
      expect(resolved).toEqual({
        status: "committed",
        value: { status: "accepted", receipt: `receipt:${replyTo.id}`, duplicate: false },
        woke: ["json-ex"],
      });

      const acquire = () =>
        createCellGuest(function* (cells) {
          return yield* exchange<{ route: string }, string, string, "declined">(
            cells,
            { role: "mailbox-sender", ref: inboxRef },
            "approve",
            { route: "OSAKA" },
          );
        });

      const done = await runOp(
        effection,
        runCellExecution(effection.composition, store, {
          id: "json-ex",
          program: "json-ex/1",
          acquire: function* () {
            return acquire();
          },
          equals: isDeepStrictEqual,
        }),
      );
      expect(done).toEqual({ status: "completed", value: { ok: true, value: "yes" } });

      // Reopened duplicate retry recovers exact receipt after completion!
      const dup = await runOp(
        effection,
        store.transact(() =>
          resolveExchange(replyTo, { ok: true, value: "yes" }, { equals: isDeepStrictEqual }),
        ),
      );
      expect(dup).toEqual({
        status: "committed",
        value: { status: "accepted", receipt: `receipt:${replyTo.id}`, duplicate: true },
        woke: [],
      });
      db.close();
    }
  });
});
