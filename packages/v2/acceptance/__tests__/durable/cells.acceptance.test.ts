import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Operation } from "@standard-durability/core";
import {
  CellClosedError,
  EmptyRetryError,
  cellHandle,
  createCellGuest,
  orElse,
  retry,
  runCellExecution,
  stepCellExecution,
  type CellLibrary,
  type CellRef,
  type CellStore,
  type ReadableCell,
  type Tx,
  type WritableCell,
} from "@sweatpan.ts/durable/cells";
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

// --- User-space helpers ---

function* takeFrom<T>(box: WritableCell<readonly T[]>): Tx<T> {
  const items = yield* box.read();
  if (items.length === 0) {
    return yield* retry();
  }
  yield* box.write(items.slice(1));
  return items[0];
}

function* putInto<T>(box: WritableCell<readonly T[]>, item: T): Tx<void> {
  const items = yield* box.read();
  yield* box.write([...items, item]);
}

type DeferredState<T> = { readonly pending: true } | { readonly pending: false; readonly value: T };

function* createSimpleDeferred<T>(cells: CellLibrary) {
  const cell = yield* cells.createCell<DeferredState<T>>({ pending: true });
  return {
    ref: cell.ref,
    receive(): Tx<T> {
      return (function* () {
        const state = yield* cell.read();
        if (state.pending) {
          return yield* retry();
        }
        return state.value;
      })();
    },
  };
}

function resolveSimpleDeferred<T>(
  ref: CellRef,
  value: T,
): Tx<"resolved" | "already-resolved" | "closed"> {
  const cell = cellHandle<DeferredState<T>>(ref);
  return (function* () {
    if (yield* cell.closed()) {
      return "closed";
    }
    const state = yield* cell.read();
    if (!state.pending) {
      return "already-resolved";
    }
    yield* cell.write({ pending: false, value });
    return "resolved";
  })();
}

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

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  for (const driver of stores) {
    describe(`${runtime.name} + ${driver.name}: durable cells, atomic decisions and scoped ownership`, () => {
      it("preserves cell identity and value across replay without resetting initial state", async () => {
        const store = driver.create();
        const gate = await runOp(runtime, store.allocate<boolean>(false));
        let allocatedRef: CellRef | undefined;

        const acquire = () =>
          createCellGuest(function* (cells) {
            const count = yield* cells.createCell(0);
            allocatedRef = count.ref;
            yield* cells.write(count, 1);
            yield* cells.atomic(function* () {
              const open = yield* gate.read();
              if (!open) {
                return yield* retry();
              }
              return open;
            }, "wait-gate");
            return yield* cells.read(count);
          });

        await runOp(runtime, store.admit("exec-1", "counter/1", null));
        const parked = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "exec-1",
            program: "counter/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(parked).toEqual({ status: "waiting", interests: [gate.ref.id] });
        expect(allocatedRef).toBeDefined();

        // Standalone store.close must reject execution-owned cells!
        await expect(runOp(runtime, store.close(allocatedRef!))).rejects.toThrow(
          "Cannot close execution-owned cell",
        );

        const countHandle = cellHandle<number>(allocatedRef!);
        const committed = await runOp(
          runtime,
          store.transact(function* () {
            const current = yield* countHandle.read();
            expect(current).toBe(1);
            yield* countHandle.write(42);
            yield* gate.write(true);
            return current;
          }),
        );
        expect(committed).toEqual({ status: "committed", value: 1, woke: ["exec-1"] });

        const completed = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "exec-1",
            program: "counter/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(completed).toEqual({ status: "completed", value: 42 });

        await expect(
          runOp(
            runtime,
            store.transact(function* () {
              yield* countHandle.write(99);
            }),
          ),
        ).rejects.toThrow(CellClosedError);

        const isClosed = await runOp(
          runtime,
          store.transact(() => countHandle.closed()),
        );
        expect(isClosed).toEqual({ status: "committed", value: true, woke: [] });
      });

      it("rolls back staged writes on retry, ignores unrelated writes, and replays accepted pair without consuming newer messages", async () => {
        const store = driver.create();
        const boxA = await runOp(runtime, store.allocate<readonly string[]>(["Tokyo", "Osaka"]));
        const boxB = await runOp(runtime, store.allocate<readonly string[]>([]));
        const boxC = await runOp(runtime, store.allocate<readonly string[]>([]));

        const acquire = () =>
          createCellGuest(function* (cells) {
            const [first, second] = yield* cells.atomic(function* () {
              const a = yield* takeFrom(boxA);
              const b = yield* takeFrom(boxB);
              return [a, b] as const;
            }, "pair-take");
            return `${first}/${second}`;
          });

        await runOp(runtime, store.admit("pair-1", "pair/1", null));
        const parked = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "pair-1",
            program: "pair/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(parked.status).toBe("waiting");
        if (parked.status === "waiting") {
          expect(new Set(parked.interests)).toEqual(new Set([boxA.ref.id, boxB.ref.id]));
        }

        expect(
          await runOp(
            runtime,
            store.transact(() => boxA.read()),
          ),
        ).toEqual({
          status: "committed",
          value: ["Tokyo", "Osaka"],
          woke: [],
        });

        expect(
          await runOp(
            runtime,
            store.transact(() => putInto(boxC, "noise")),
          ),
        ).toEqual({
          status: "committed",
          value: undefined,
          woke: [],
        });
        expect((await runOp(runtime, store.readExecution("pair-1")))?.status).toBe("waiting");

        expect(
          await runOp(
            runtime,
            store.transact(() => putInto(boxB, "2B")),
          ),
        ).toEqual({
          status: "committed",
          value: undefined,
          woke: ["pair-1"],
        });
        expect(await runOp(runtime, store.eligible())).toEqual(["pair-1"]);

        const accepted = await runOp(
          runtime,
          stepCellExecution(runtime.composition, store, {
            id: "pair-1",
            program: "pair/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(accepted).toEqual({ status: "accepted", sequence: 0 });

        await runOp(
          runtime,
          store.transact(() => putInto(boxB, "3C")),
        );

        const finished = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "pair-1",
            program: "pair/1",
            acquire: function* () {
              return acquire();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(finished).toEqual({ status: "completed", value: "Tokyo/2B" });

        expect(
          await runOp(
            runtime,
            store.transact(function* () {
              return { a: yield* boxA.read(), b: yield* boxB.read() };
            }),
          ),
        ).toEqual({
          status: "committed",
          value: { a: ["Osaka"], b: ["3C"] },
          woke: [],
        });
      });

      it("preserves winning orElse branch dependencies for outer retry, isolates mutable staged values, and propagates catchable branch errors", async () => {
        const store = driver.create();
        const cellA = await runOp(runtime, store.allocate<{ n: number }>({ n: 1 }));
        const cellB = await runOp(runtime, store.allocate<string>("initial"));
        const closedCell = await runOp(runtime, store.allocate<string>("dead"));
        await runOp(runtime, store.close(closedCell.ref));

        // 1. Successful orElse branch followed by outer retry() must retain winning branch's reads!
        const outerRetry = await runOp(
          runtime,
          store.transact(function* () {
            const val = yield* orElse(
              function* () {
                const a = yield* cellA.read();
                return a.n;
              },
              function* () {
                return 99;
              },
            );
            if (val === 1) {
              return yield* retry();
            }
            return val;
          }),
        );
        expect(outerRetry).toEqual({ status: "retry", interests: [cellA.ref.id] });

        // 2. Speculative mutation of an inherited staged object in a retrying branch must NOT leak!
        const isolated = await runOp(
          runtime,
          store.transact(function* () {
            yield* cellA.write({ n: 1 });
            return yield* orElse(
              function* () {
                const staged = yield* cellA.read();
                staged.n = 999; // mutate in place before retrying!
                return yield* retry();
              },
              function* () {
                const afterRollback = yield* cellA.read();
                return afterRollback.n;
              },
            );
          }),
        );
        expect(isolated).toEqual({ status: "committed", value: 1, woke: [] });

        // 3. CellClosedError escaping an orElse branch must be catchable by the enclosing transaction!
        const caughtBranch = await runOp(
          runtime,
          store.transact(function* () {
            try {
              return yield* orElse(
                function* () {
                  return yield* closedCell.read();
                },
                function* () {
                  return yield* cellB.read();
                },
              );
            } catch (error) {
              if (error instanceof CellClosedError) {
                return `caught-branch:${error.ref.id}`;
              }
              throw error;
            }
          }),
        );
        expect(caughtBranch).toEqual({
          status: "committed",
          value: `caught-branch:${closedCell.ref.id}`,
          woke: [],
        });

        // 4. Caught exception inside an orElse branch followed by outer retry() MUST retain
        // cells read by the throwing branch while discarding its staged writes!
        const caughtThenRetry = await runOp(
          runtime,
          store.transact(function* () {
            try {
              return yield* orElse(
                function* () {
                  const current = yield* cellB.read();
                  yield* cellB.write("mutated-before-throw");
                  if (current === "initial") {
                    throw new Error("branch-domain-error");
                  }
                  return current;
                },
                function* () {
                  return "fallback";
                },
              );
            } catch {
              return yield* retry();
            }
          }),
        );
        expect(caughtThenRetry).toEqual({ status: "retry", interests: [cellB.ref.id] });
        expect(
          await runOp(
            runtime,
            store.transact(() => cellB.read()),
          ),
        ).toEqual({
          status: "committed",
          value: "initial",
          woke: [],
        });

        // 5. Nesting fresh store.transact inside replayable cells.atomic() MUST fail closed at runtime!
        const acquireNested = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(function* () {
              // Cast bypasses compile-time FreshAuthority guard to verify runtime enforcement.
              return yield* store.transact(() => cellB.read()) as unknown as Tx<unknown>;
            }, "nested-fresh");
          });
        await runOp(runtime, store.admit("nest-1", "nest/1", null));
        await expect(
          runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id: "nest-1",
              program: "nest/1",
              acquire: function* () {
                return acquireNested();
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ).rejects.toThrow(
          "Cannot nest a fresh store.transact inside a replayable atomic transaction",
        );
      });

      it("replaces old interests on re-retry and handles two waiters racing one item (readiness does not reserve)", async () => {
        const store = driver.create();
        const boxA = await runOp(runtime, store.allocate<readonly string[]>([]));
        const boxB = await runOp(runtime, store.allocate<readonly string[]>([]));
        const phase = await runOp(runtime, store.allocate<"a" | "b">("a"));

        // Re-retry interest replacement: first parks on {phase, boxA}; when phase switches to "b",
        // re-parks on {phase, boxB} — subsequent writes to boxA must NOT wake it.
        const acquireSwitcher = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(function* () {
              const mode = yield* phase.read();
              return mode === "a" ? yield* takeFrom(boxA) : yield* takeFrom(boxB);
            }, "switch-box");
          });

        await runOp(runtime, store.admit("sw-1", "switch/1", null));
        const p1 = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "sw-1",
            program: "switch/1",
            acquire: function* () {
              return acquireSwitcher();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(p1.status).toBe("waiting");
        if (p1.status === "waiting") {
          expect(new Set(p1.interests)).toEqual(new Set([phase.ref.id, boxA.ref.id]));
        }

        await runOp(
          runtime,
          store.transact(() => phase.write("b")),
        );
        const p2 = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "sw-1",
            program: "switch/1",
            acquire: function* () {
              return acquireSwitcher();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(p2.status).toBe("waiting");
        if (p2.status === "waiting") {
          expect(new Set(p2.interests)).toEqual(new Set([phase.ref.id, boxB.ref.id]));
        }

        // Writing to boxA must NOT wake sw-1 anymore!
        const noiseA = await runOp(
          runtime,
          store.transact(() => putInto(boxA, "stale")),
        );
        expect(noiseA).toEqual({ status: "committed", value: undefined, woke: [] });

        // Two waiters racing one item in shared queue.
        const shared = await runOp(runtime, store.allocate<readonly string[]>([]));
        const acquireConsumer = () =>
          createCellGuest(function* (cells) {
            return yield* cells.atomic(() => takeFrom(shared), "consume");
          });

        await runOp(runtime, store.admit("c1", "consume/1", null));
        await runOp(runtime, store.admit("c2", "consume/1", null));
        for (const id of ["c1", "c2"]) {
          await runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id,
              program: "consume/1",
              acquire: function* () {
                return acquireConsumer();
              },
              equals: isDeepStrictEqual,
            }),
          );
        }

        const pub1 = await runOp(
          runtime,
          store.transact(() => putInto(shared, "only-one")),
        );
        expect(pub1.status).toBe("committed");
        if (pub1.status === "committed") {
          expect(new Set(pub1.woke)).toEqual(new Set(["c1", "c2"]));
        }

        const win = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "c1",
            program: "consume/1",
            acquire: function* () {
              return acquireConsumer();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(win).toEqual({ status: "completed", value: "only-one" });

        // Loser rechecks and re-parks cleanly; later item completes loser.
        const lose = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "c2",
            program: "consume/1",
            acquire: function* () {
              return acquireConsumer();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(lose).toEqual({ status: "waiting", interests: [shared.ref.id] });

        await runOp(
          runtime,
          store.transact(() => putInto(shared, "second")),
        );
        const c2Done = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "c2",
            program: "consume/1",
            acquire: function* () {
              return acquireConsumer();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(c2Done).toEqual({ status: "completed", value: "second" });
      });

      it("supports cancellation before first suspension, between steps, inside critical regions, and during cleanup", async () => {
        const store = driver.create();

        // 1. Cancel immediately after admit (position 0, no pending boundary yet).
        const acquireSimple = () =>
          createCellGuest(function* (cells) {
            const c = yield* cells.createCell("never");
            return yield* cells.read(c);
          });
        await runOp(runtime, store.admit("cancel-0", "cancel0/1", null));
        await runOp(runtime, store.cancel("cancel-0", "aborted-before-start"));
        const res0 = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "cancel-0",
            program: "cancel0/1",
            acquire: function* () {
              return acquireSimple();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(res0).toEqual({ status: "cancelled", reason: "aborted-before-start" });

        // 2. Cancel between accepted decisions (eligible, pending undefined), with protected cleanup
        // that suspends on a gate and survives repeated cancel() calls.
        const cleanupGate = await runOp(runtime, store.allocate<boolean>(false));
        const cleanupLog = await runOp(runtime, store.allocate<readonly string[]>([]));
        const bodyGate = await runOp(runtime, store.allocate<boolean>(false));

        const acquireWithCleanup = () =>
          createCellGuest(function* (cells, scope) {
            const owned = yield* cells.createCell("live");
            yield* scope.ensure(function* () {
              // Cleanup suspends waiting for cleanupGate; repeated cancellation must preserve it!
              yield* cells.atomic(function* () {
                if (!(yield* cleanupGate.read())) {
                  return yield* retry();
                }
                const log = yield* cleanupLog.read();
                yield* cleanupLog.write([...log, `cleaned:${owned.ref.id}`]);
              }, "cleanup-step");
            });
            yield* cells.atomic(function* () {
              if (!(yield* bodyGate.read())) {
                return yield* retry();
              }
            }, "body-wait");
            return "unreachable";
          });

        await runOp(runtime, store.admit("cancel-clean", "clean/1", null));
        // Step ONCE (only allocates `owned` — now eligible with pending === undefined!).
        const step0 = await runOp(
          runtime,
          stepCellExecution(runtime.composition, store, {
            id: "cancel-clean",
            program: "clean/1",
            acquire: function* () {
              return acquireWithCleanup();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(step0).toEqual({ status: "accepted", sequence: 0 });

        // Cancel right between accepted steps!
        await runOp(runtime, store.cancel("cancel-clean", "stop-now"));
        const parkedInCleanup = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "cancel-clean",
            program: "clean/1",
            acquire: function* () {
              return acquireWithCleanup();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(parkedInCleanup).toEqual({ status: "waiting", interests: [cleanupGate.ref.id] });

        // Repeated cancel during suspended cleanup must NOT abandon cleanup.
        await runOp(runtime, store.cancel("cancel-clean", "second-cancel"));
        await runOp(
          runtime,
          store.transact(() => cleanupGate.write(true)),
        );

        const cancelledDone = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "cancel-clean",
            program: "clean/1",
            acquire: function* () {
              return acquireWithCleanup();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(cancelledDone).toEqual({ status: "cancelled", reason: "stop-now" });

        const log = await runOp(
          runtime,
          store.transact(() => cleanupLog.read()),
        );
        expect(log.status).toBe("committed");
        if (log.status === "committed") {
          expect(log.value).toHaveLength(1);
          expect(log.value[0]).toMatch(/^cleaned:cell:cancel-clean:0$/);
        }
      });

      it("surfaces CellClosedError on both guest read and guest write and rejects incompatible replay", async () => {
        const store = driver.create();
        const external = await runOp(runtime, store.allocate<string>("open"));

        // Guest catches CellClosedError on write as well as read.
        const acquireWriter = () =>
          createCellGuest(function* (cells) {
            try {
              yield* cells.atomic(function* () {
                const value = yield* external.read();
                if (value === "open") {
                  return yield* retry();
                }
                yield* external.write("updated");
              }, "write-external");
              return "wrote";
            } catch (error) {
              if (error instanceof CellClosedError) {
                return `caught:${error.ref.id}`;
              }
              throw error;
            }
          });

        await runOp(runtime, store.admit("catch-w", "catch-w/1", null));
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "catch-w",
            program: "catch-w/1",
            acquire: function* () {
              return acquireWriter();
            },
            equals: isDeepStrictEqual,
          }),
        );
        await runOp(runtime, store.close(external.ref));
        const res = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "catch-w",
            program: "catch-w/1",
            acquire: function* () {
              return acquireWriter();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(res).toEqual({ status: "completed", value: `caught:${external.ref.id}` });

        // Reject reconstructed guest that completes immediately instead of reproducing parked request!
        const gate = await runOp(runtime, store.allocate<boolean>(false));
        let mutateProgram = false;
        const acquireDivergent = () =>
          createCellGuest(function* (cells) {
            if (mutateProgram) {
              return "skipped-wait";
            }
            yield* cells.atomic(function* () {
              if (!(yield* gate.read())) {
                return yield* retry();
              }
            }, "gate-wait");
            return "done";
          });

        await runOp(runtime, store.admit("div-1", "div/1", null));
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "div-1",
            program: "div/1",
            acquire: function* () {
              return acquireDivergent();
            },
            equals: isDeepStrictEqual,
          }),
        );
        await runOp(
          runtime,
          store.transact(() => gate.write(true)),
        );
        mutateProgram = true;
        await expect(
          runOp(
            runtime,
            stepCellExecution(runtime.composition, store, {
              id: "div-1",
              program: "div/1",
              acquire: function* () {
                return acquireDivergent();
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ).rejects.toThrow("Reconstructed guest completed instead of reproducing parked request");
      });

      it("rejects empty retry, rolls back mutations on thrown errors and unserializable results identically across Memory and SQLite", async () => {
        const store = driver.create();
        const counter = await runOp(runtime, store.allocate(10));

        await expect(
          runOp(
            runtime,
            store.transact(() => retry()),
          ),
        ).rejects.toThrow(EmptyRetryError);

        await expect(
          runOp(
            runtime,
            store.transact(function* () {
              yield* counter.write(999);
              throw new Error("boom");
            }),
          ),
        ).rejects.toThrow("boom");

        // Returning an uncloneable/unserializable function must roll back cell writes in BOTH adapters!
        await expect(
          runOp(
            runtime,
            store.transact(function* () {
              yield* counter.write(777);
              return () => "unserializable";
            }),
          ),
        ).rejects.toThrow();

        expect(
          await runOp(
            runtime,
            store.transact(() => counter.read()),
          ),
        ).toEqual({
          status: "committed",
          value: 10,
          woke: [],
        });
      });

      it("recovers cleanly when two concurrent drivers race to advance the same execution", async () => {
        const store = driver.create();
        const counter = await runOp(runtime, store.allocate(0));

        const acquire = () =>
          createCellGuest(function* (cells) {
            yield* cells.atomic(function* () {
              const current = yield* counter.read();
              yield* counter.write(current + 1);
            }, "inc-1");
            yield* cells.atomic(function* () {
              const current = yield* counter.read();
              yield* counter.write(current + 1);
            }, "inc-2");
            return yield* cells.read(counter);
          });

        await runOp(runtime, store.admit("race-1", "race/1", null));
        // Launch two concurrent runCellExecution drivers against the same execution.
        const [r1, r2] = await Promise.all([
          runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id: "race-1",
              program: "race/1",
              acquire: function* () {
                return acquire();
              },
              equals: isDeepStrictEqual,
            }),
          ),
          runOp(
            runtime,
            runCellExecution(runtime.composition, store, {
              id: "race-1",
              program: "race/1",
              acquire: function* () {
                return acquire();
              },
              equals: isDeepStrictEqual,
            }),
          ),
        ]);
        expect(r1).toEqual({ status: "completed", value: 2 });
        expect(r2).toEqual({ status: "completed", value: 2 });
        expect(
          await runOp(
            runtime,
            store.transact(() => counter.read()),
          ),
        ).toEqual({
          status: "committed",
          value: 2,
          woke: [],
        });
      });

      it("composes a scoped deferred and wakes observers when owner cancels", async () => {
        const store = driver.create();
        const publishedRef = await runOp(runtime, store.allocate<CellRef | null>(null));

        const acquireOwner = () =>
          createCellGuest(function* (cells) {
            const reply = yield* createSimpleDeferred<string>(cells);
            yield* cells.write(publishedRef, reply.ref);
            return yield* cells.atomic(() => reply.receive(), "await-reply");
          });

        const acquireObserver = () =>
          createCellGuest(function* (cells) {
            const ref = yield* cells.atomic(function* () {
              const found = yield* publishedRef.read();
              if (!found) {
                return yield* retry();
              }
              return found;
            }, "wait-ref");
            const watched: ReadableCell<DeferredState<string>> = cells.readOnlyCell(ref);
            return yield* cells.atomic(function* () {
              if (yield* watched.closed()) {
                return "owner-gone";
              }
              const state = yield* watched.read();
              if (state.pending) {
                return yield* retry();
              }
              return `seen:${state.value}`;
            }, "watch-deferred");
          });

        await runOp(runtime, store.admit("owner-1", "owner/1", null));
        await runOp(runtime, store.admit("obs-1", "observer/1", null));

        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "owner-1",
            program: "owner/1",
            acquire: function* () {
              return acquireOwner();
            },
            equals: isDeepStrictEqual,
          }),
        );
        await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "obs-1",
            program: "observer/1",
            acquire: function* () {
              return acquireObserver();
            },
            equals: isDeepStrictEqual,
          }),
        );

        await runOp(runtime, store.cancel("owner-1", "passenger-cancelled"));
        const ownerCancelled = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "owner-1",
            program: "owner/1",
            acquire: function* () {
              return acquireOwner();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(ownerCancelled).toEqual({ status: "cancelled", reason: "passenger-cancelled" });

        expect(await runOp(runtime, store.eligible())).toEqual(["obs-1"]);
        const obsDone = await runOp(
          runtime,
          runCellExecution(runtime.composition, store, {
            id: "obs-1",
            program: "observer/1",
            acquire: function* () {
              return acquireObserver();
            },
            equals: isDeepStrictEqual,
          }),
        );
        expect(obsDone).toEqual({ status: "completed", value: "owner-gone" });

        const ref = await runOp(
          runtime,
          store.transact(() => publishedRef.read()),
        );
        const late = await runOp(
          runtime,
          store.transact(() =>
            resolveSimpleDeferred((ref as { status: "committed"; value: CellRef }).value, "2B"),
          ),
        );
        expect(late).toEqual({ status: "committed", value: "closed", woke: [] });
      });
    });
  }
});

describe("cross-runtime file-backed SQLite reopen and JSON serializer parity", () => {
  it("survives closing and reopening a file-backed SQLite DB across Effect and Effection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sweatpants-cells-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "cells.sqlite");

    const openStore = (serializer: Serializer = v8Serializer) => {
      const db = new DatabaseSync(file);
      const store = createSqliteCellStore({
        connection: createNodeSqliteConnection(db),
        serialization: {
          *resolve() {
            return serializer;
          },
        },
        equals: isDeepStrictEqual,
      });
      return { db, store };
    };

    const effect = createEffectRuntime();
    const effection = createEffectionRuntime();

    // Process 1 (Effect): allocate boxes, admit, park on pair, close DB.
    let boxARef: CellRef;
    let boxBRef: CellRef;
    {
      const { db, store } = openStore();
      const boxA = await runOp(effect, store.allocate<readonly string[]>(["Tokyo", "Osaka"]));
      const boxB = await runOp(effect, store.allocate<readonly string[]>([]));
      boxARef = boxA.ref;
      boxBRef = boxB.ref;

      const acquire = () =>
        createCellGuest(function* (cells) {
          const [a, b] = yield* cells.atomic(function* () {
            return [
              yield* takeFrom(cellHandle<readonly string[]>(boxARef)),
              yield* takeFrom(cellHandle<readonly string[]>(boxBRef)),
            ] as const;
          }, "cross-pair");
          return `${a}/${b}`;
        });

      await runOp(effect, store.admit("cross-1", "cross/1", null));
      const parked = await runOp(
        effect,
        runCellExecution(effect.composition, store, {
          id: "cross-1",
          program: "cross/1",
          acquire: function* () {
            return acquire();
          },
          equals: isDeepStrictEqual,
        }),
      );
      expect(parked.status).toBe("waiting");
      db.close();
    }

    // Process 2 (Effection): reopen file DB, publish 2B, commit ONE step, publish 3C, close DB.
    {
      const { db, store } = openStore();
      const acquire = () =>
        createCellGuest(function* (cells) {
          const [a, b] = yield* cells.atomic(function* () {
            return [
              yield* takeFrom(cellHandle<readonly string[]>(boxARef)),
              yield* takeFrom(cellHandle<readonly string[]>(boxBRef)),
            ] as const;
          }, "cross-pair");
          return `${a}/${b}`;
        });

      await runOp(
        effection,
        store.transact(() => putInto(cellHandle<readonly string[]>(boxBRef), "2B")),
      );
      const accepted = await runOp(
        effection,
        stepCellExecution(effection.composition, store, {
          id: "cross-1",
          program: "cross/1",
          acquire: function* () {
            return acquire();
          },
          equals: isDeepStrictEqual,
        }),
      );
      expect(accepted).toEqual({ status: "accepted", sequence: 0 });
      await runOp(
        effection,
        store.transact(() => putInto(cellHandle<readonly string[]>(boxBRef), "3C")),
      );
      db.close();
    }

    // Process 3 (Effect): reopen file DB, replay accepted Tokyo/2B without touching Osaka or 3C.
    {
      const { db, store } = openStore();
      const acquire = () =>
        createCellGuest(function* (cells) {
          const [a, b] = yield* cells.atomic(function* () {
            return [
              yield* takeFrom(cellHandle<readonly string[]>(boxARef)),
              yield* takeFrom(cellHandle<readonly string[]>(boxBRef)),
            ] as const;
          }, "cross-pair");
          return `${a}/${b}`;
        });

      const finished = await runOp(
        effect,
        runCellExecution(effect.composition, store, {
          id: "cross-1",
          program: "cross/1",
          acquire: function* () {
            return acquire();
          },
          equals: isDeepStrictEqual,
        }),
      );
      expect(finished).toEqual({ status: "completed", value: "Tokyo/2B" });

      const left = await runOp(
        effect,
        store.transact(function* () {
          return {
            a: yield* cellHandle<readonly string[]>(boxARef).read(),
            b: yield* cellHandle<readonly string[]>(boxBRef).read(),
          };
        }),
      );
      expect(left).toEqual({
        status: "committed",
        value: { a: ["Osaka"], b: ["3C"] },
        woke: [],
      });
      db.close();
    }
  });
});
