import { isDeepStrictEqual } from "node:util";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import type { Outcome } from "@standard-durability/core";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import { createToolHost, defineTool } from "@sweatpan.ts/tools";
import { createToolSession } from "@sweatpan.ts/tools/internal";
import { send } from "@sweatpan.ts/durable/program";
import { createProgram, defineFunction } from "@sweatpan.ts/hosting/program";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createMemoryJournalStore } from "@sweatpan.ts/storage-memory";
import { createSqliteJournalStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { createSqliteDatabaseRig } from "@sweatpan.ts/testing";
import { forEachRuntime } from "../runtime/assembly.ts";

const selection = defineEffect({
  key: "travel/seat",
  context: z.string().transform((flight) => ({ flight })),
  response: z.string(),
  resolve: (context, code) => context.flight + ":" + code.toLowerCase(),
});

const reservation = defineTool("travel/reserve")
  .parameters(z.string())
  .elicits({ selection })
  .execute(function* (flight, ctx) {
    return yield* ctx.elicit.selection(flight);
  });

const quoteInsurance = defineEffect({
  key: "insurance/quote",
  context: z.string(),
  response: z.number(),
});
const trip = defineFunction({
  id: "travel/plan",
  input: z.string(),
  requires: { elicit: { selection }, call: { quoteInsurance } },
  *run(flight, ctx) {
    return yield* ctx.elicit.selection(flight);
  },
});

const approval = defineFunction({
  id: "purchase/approval",
  input: z.string(),
  requires: {
    approve: {
      manager: defineEffect({
        key: "purchase/manager",
        failure: z.literal("declined"),
        context: z.string(),
        response: z.boolean(),
      }),
    },
  },
  *run(order, ctx) {
    return yield* ctx.approve.manager(order);
  },
});

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  for (const backend of ["memory", "sqlite"]) {
    function storage<R>(program: string) {
      const options = { program, equals: isDeepStrictEqual };
      const memory = createMemoryJournalStore<R, CapabilityRequest, unknown, string>(options);
      if (backend === "memory") {
        return { store: () => memory, open: memory.open, reopen: memory.open };
      }
      const db = createSqliteDatabaseRig();
      onTestFinished(() => db.close());
      function store() {
        return createSqliteJournalStore<R, CapabilityRequest, unknown, string, unknown, Y>({
          ...options,
          id: "run",
          connection: createNodeSqliteConnection(db.database),
          serialization: {
            *resolve() {
              return v8Serializer;
            },
          },
        });
      }
      const open = () => store().open();
      return {
        store,
        open,
        reopen() {
          db.reopen();
          return open();
        },
      };
    }

    it(
      runtime.name +
        "/" +
        backend +
        ": a separately hosted operative sends a wire outcome to the allocated address",
      async () => {
        let allowed = true;
        const seat = defineEffect({
          key: "seats/choose",
          context: z.string().transform((flight) => ({ flight })),
          response: z.object({ code: z.string() }),
          failure: z.literal("declined"),
          resolve: ({ flight }, { code }) => flight + ":" + code.toLowerCase(),
        });
        const booking = defineFunction({
          id: "book",
          input: z.string(),
          requires: { select: { seat } },
          *run(flight, ctx) {
            return yield* ctx.select.seat(flight);
          },
        });
        const principal = storage<Outcome<string, "declined">>(booking.id);
        const bind = (open: typeof principal.open) =>
          createProgram(runtime, booking, {
            journal: open(),
            revision: "travel/1",
            matches: isDeepStrictEqual,
            authorize(action) {
              if (action === "reply" && !allowed) {
                throw new Error("Access revoked");
              }
            },
          });
        const first = bind(principal.open);
        const wait = await runtime.start(() => first.start("SEA")).result;
        if (wait.state !== "waiting") {
          throw new Error("Expected seat request");
        }
        const inbox = first.inbox(seat);
        const [message] = await runtime.start(() => inbox.messages()).result;
        if (!message) {
          throw new Error("Missing submission");
        }
        expect(message.request).toEqual({ flight: "SEA" });
        const replyTo = structuredClone(message.replyTo);
        const outcome = { ok: true as const, value: { code: "2B" } };
        const operative = defineFunction({
          id: "seat-desk",
          input: z.string(),
          requires: { deliver: { seat: inbox.transport } },
          *run(code) {
            yield send(replyTo, { ok: true, value: { code } });
            return "submitted";
          },
        });
        const desk = storage<string>(operative.id);
        const serve = (open: typeof desk.open, recipient: typeof first) =>
          createProgram(runtime, operative, {
            journal: open(),
            revision: "desk/1",
            matches: isDeepStrictEqual,
            *configure(effects) {
              yield* effects.install(
                inbox.transport,
                recipient.inbox(seat).transport.implementation,
              );
            },
          });
        const original = await runtime.start(() => principal.open().read()).result;
        const unbound = createProgram(runtime, operative, {
          journal: storage<string>(operative.id).open(),
          revision: "desk/1",
          matches: isDeepStrictEqual,
        });
        await expect(runtime.start(() => unbound.start("2B")).result).rejects.toThrow(
          "No installed service",
        );
        const wrong = bind(storage<Outcome<string, "declined">>(booking.id).open);
        const otherWait = await runtime.start(() => wrong.start("SEA")).result;
        if (otherWait.state !== "waiting") {
          throw new Error("Expected second seat request");
        }
        await expect(
          runtime.start(() => serve(storage<string>(operative.id).open, wrong).start("2B")).result,
        ).rejects.toThrow("Unknown resource grant");
        expect(await runtime.start(() => wrong.available()).result).toMatchObject([
          { grant: otherWait.grant },
        ]);
        expect(await runtime.start(() => first.available()).result).toMatchObject([
          { grant: wait.grant },
        ]);
        allowed = false;
        await expect(
          runtime.start(() => serve(storage<string>(operative.id).open, first).start("2B")).result,
        ).rejects.toThrow("Access revoked");
        allowed = true;
        const fresh = bind(principal.reopen);
        expect(await runtime.start(() => serve(desk.open, fresh).start("2B")).result).toMatchObject(
          { state: "completed", value: "submitted" },
        );
        expect(await runtime.start(() => fresh.available()).result).toEqual([]);
        expect((await runtime.start(() => principal.open().read()).result).frontier).toEqual(
          original.frontier,
        );
        const accepted = await runtime.start(() => fresh.respond({ grant: wait.grant, outcome }))
          .result;
        expect(accepted).toMatchObject({ duplicate: true, occurrence: wait.grant });
        const entry = await runtime.start(function* () {
          const state = yield* desk.reopen().read();
          return yield* state.history.at(0);
        }).result;
        expect(entry?.outcome).toEqual({
          ok: true,
          value: { ok: true, value: { ...accepted, duplicate: false } },
        });
        expect(await runtime.start(() => fresh.run()).result).toEqual({
          state: "completed",
          value: { ok: true, value: "SEA:2b" },
        });
        await expect(
          runtime.start(() => serve(storage<string>(operative.id).open, fresh).start("2b")).result,
        ).rejects.toThrow("Conflicting original reply");
        expect(
          await runtime.start(() => serve(storage<string>(operative.id).open, fresh).start("2B"))
            .result,
        ).toMatchObject({ state: "completed" });
        allowed = false;
        await expect(
          runtime.start(() => serve(storage<string>(operative.id).open, fresh).start("2B")).result,
        ).rejects.toThrow("Access revoked");
      },
    );

    for (const decision of ["accept", "decline"] as const) {
      it(
        runtime.name +
          "/" +
          backend +
          ": a reservation forwards its declared " +
          decision +
          " once, but ordinary return data stays intact",
        async () => {
          const issueTicket = defineEffect({
            key: "tickets/issue",
            context: z.string(),
            response: z.string(),
          });
          const reserve = defineTool("travel/reservation")
            .parameters(z.string())
            .elicits({ chooseSeat: selection })
            .execute(
              function* (flight, ctx) {
                return yield* ctx.elicit.chooseSeat(flight);
              },
              { result: "outcome" },
            );
          const plainReserve = defineTool(reserve.id)
            .parameters(reserve.context)
            .elicits(reserve.elicits)
            .execute(reserve.body);
          const ordinary = defineTool("travel/data")
            .parameters(z.string())
            .execute(function* () {
              return { ok: false as const, error: "declined" };
            });
          const book = defineTool("travel/booking")
            .parameters(z.string())
            .capabilities({ reserve, ordinary, issueTicket })
            .execute(function* (flight, ctx) {
              const data = yield* ctx.call.ordinary(flight);
              const seat = yield* ctx.call.reserve(flight);
              if (!seat.ok) {
                return { data, result: seat };
              }
              return { data, result: yield* ctx.call.issueTicket(seat.value) };
            });
          const db = storage<unknown>(book.id);
          const root = db.store().id;
          const issued: string[] = [];
          const open = () =>
            createToolHost(runtime, {
              name: "booking",
              storage: {
                matches: isDeepStrictEqual,
                *acquire() {
                  return db.store();
                },
              },
              *configure({ effects, tool }) {
                if (tool.id === book.id) {
                  yield* effects.install(tool === book ? reserve : plainReserve, {
                    kind: "owned",
                    revision: "seats/1",
                  });
                  yield* effects.provide(issueTicket, (seat) => {
                    issued.push(seat);
                    return "ticket:" + seat;
                  });
                }
              },
            }).operations;
          const step = await runtime.start(() => open().invoke(book, root, "SEA")).result;
          if (step.state !== "waiting") {
            throw new Error("Expected seat choice");
          }
          const { grant, target } = step.interactions[0];
          const decline = { ok: false as const, error: "declined" };
          const outcome = decision === "accept" ? { ok: true as const, value: "2B" } : decline;
          db.reopen();
          const receipt = await runtime.start(() =>
            open().respond(book, root, { grant, target, outcome }),
          ).result;
          expect(receipt.duplicate).toBe(false);
          expect(issued).toEqual([]);
          db.reopen();
          // The same ID and revision must not reinterpret an outstanding
          // child call as plain data after recovery.
          const changed = defineTool(book.id)
            .parameters(z.string())
            .capabilities({ reserve: plainReserve, ordinary, issueTicket })
            .execute(function* (flight, ctx) {
              yield* ctx.call.ordinary(flight);
              return yield* ctx.call.reserve(flight);
            });
          await expect(runtime.start(() => open().run(changed, root)).result).rejects.toThrow(
            "Incompatible owned binding",
          );
          const result = await runtime.start(() => open().run(book, root)).result;
          expect(result).toEqual({
            done: true,
            state: "completed",
            value: {
              data: { ok: true, value: decline },
              result: decision === "accept" ? { ok: true, value: "ticket:SEA:2b" } : decline,
            },
          });
          expect(
            await runtime.start(() => open().respond(book, root, { grant, target, outcome }))
              .result,
          ).toEqual({ ...receipt, duplicate: true });
          expect(issued).toEqual(decision === "accept" ? ["SEA:2b"] : []);
        },
      );
    }

    for (const winner of ["reply", "cancel"]) {
      it(
        runtime.name + "/" + backend + ": " + winner + " wins before the child parks again",
        async () => {
          const book = defineTool("travel/book")
            .parameters(z.string())
            .capabilities({ reservation })
            .execute(function* (input, ctx) {
              return yield* ctx.call.reservation(input);
            });
          const db = storage<unknown>(book.id);
          const root = db.store().id;
          const bind = (pause: boolean) =>
            createToolHost(runtime, {
              name: "booking",
              storage: {
                matches: isDeepStrictEqual,
                *acquire() {
                  return db.store();
                },
              },
              *configure({ tool, host, journal }) {
                if (pause && tool === reservation) {
                  yield* host.around({
                    *continuation(args, next) {
                      const state = yield* journal.read();
                      if (
                        state.status === "running" &&
                        !state.pending &&
                        state.publications?.length
                      ) {
                        return { action: "yield", reason: "after publication" };
                      }
                      return yield* next(...args);
                    },
                  });
                }
              },
            }).operations;
          const first = bind(true);
          const step = await runtime.start(() => first.invoke(book, root, "SEA")).result;
          if (step.state !== "stopped") {
            throw new Error("Expected interruption after child send");
          }
          expect(step.stop).toMatchObject({ state: "yielded", reason: "after publication" });
          const [item] = step.interactions;
          expect(item).toMatchObject({ blocking: false, context: { flight: "SEA" } });
          const reply = {
            grant: item!.grant,
            target: item!.target,
            outcome: { ok: true as const, value: "2B" },
          };
          const fresh = bind(false);
          const post = () => runtime.start(() => fresh.respond(book, root, reply)).result;
          const prior = winner === "reply" ? await post() : undefined;
          const journal = db.reopen();
          await runtime.start(function* () {
            const state = yield* journal.read();
            if (state.status !== "running" || !state.pending) {
              throw new Error("Missing parent call");
            }
            const child = yield* journal.openChild(reply.target.execution);
            expect(yield* child.read()).not.toHaveProperty("pending");
            yield* journal.cancellation.request(state.pending.id, "withdraw");
            expect(yield* fresh.interactions(book, root)).toEqual([]);
          }).result;
          if (prior) {
            expect(await post()).toEqual({ ...prior, duplicate: true });
          } else {
            await expect(post()).rejects.toMatchObject({ code: "GRANT_REVOKED" });
          }
          expect(await runtime.start(() => fresh.run(book, root)).result).toMatchObject({
            state: "cancelled",
            reason: "withdraw",
          });
        },
      );
    }

    it(
      runtime.name +
        "/" +
        backend +
        ": an early resolution never settles a held quote and replays before two reads",
      async () => {
        let capture!: (response: ServerResponse) => void;
        const captured = new Promise<ServerResponse>((resolve) => {
          capture = resolve;
        });
        const requests: string[] = [];
        const server = createServer(async (req, res) => {
          let input = "";
          for await (const bytes of req) {
            input += bytes;
          }
          requests.push(input);
          capture(res);
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        onTestFinished(async () => {
          server.close();
          server.closeAllConnections();
          await once(server, "close");
        });
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Missing server address");
        }
        const url = "http://127.0.0.1:" + address.port;
        const store = storage<{ ok: true; value: string } | { ok: false; error: unknown }>(trip.id);
        function bind(open: typeof store.open, interrupt = false) {
          const journal = open();
          const settle = journal.attempts.settle;
          const program = createProgram(runtime, trip, {
            journal: !interrupt
              ? journal
              : {
                  ...journal,
                  attempts: {
                    ...journal.attempts,
                    *settle(grant, outcome) {
                      yield* settle(grant, outcome);
                      throw new Error("lost after quote acceptance");
                    },
                  },
                },
            matches: isDeepStrictEqual,
            revision: "booking/v1",
            *configure(effects) {
              yield* effects.install(quoteInsurance, function* (input) {
                const value = yield* runtime.fromPromise(async (signal) => {
                  const response = await fetch(url, { method: "POST", body: input, signal });
                  return Number(await response.text());
                });
                return { ok: true as const, value };
              });
            },
            compose({ deferred, send }) {
              return function* (to, input) {
                const reply = yield* deferred(to);
                yield send(to, { request: input, replyTo: reply.address });
                const quote = yield* quoteInsurance.call("SEA");
                if (!quote.ok || quote.value !== 42) {
                  throw new Error("Invalid quote");
                }
                const first = yield* reply;
                const second = yield* reply;
                expect(second).toEqual(first);
                return second;
              };
            },
          });
          return { journal, program };
        }
        const first = bind(store.open, true);
        const owner = runtime.start(() => first.program.start("SEA"));
        onTestFinished(() => owner.cancel());
        const response = await Promise.race([
          captured,
          owner.result.then(() => {
            throw new Error("Expected quote");
          }),
        ]);
        const other = bind(store.open);
        const receipt = await runtime.start(function* () {
          const [seat] = yield* other.program.available();
          expect(seat).toMatchObject({ context: { flight: "SEA" }, blocking: false });
          const before = yield* other.journal.read();
          expect(before).toMatchObject({ frontier: { position: 2 }, occupied: true });
          const reply = { grant: seat!.grant, outcome: { ok: true as const, value: "2B" } };
          const winner = yield* other.program.respond(reply);
          const after = yield* other.journal.read();
          expect(after).toMatchObject({
            frontier: before.frontier,
            revision: before.revision,
            occupied: true,
          });
          expect(yield* other.program.available()).toEqual([]);
          return { reply, winner };
        }).result;
        response.end("42");
        await expect(owner.result).rejects.toThrow("lost after quote acceptance");
        const fresh = bind(store.reopen);
        await runtime.start(function* () {
          expect(yield* fresh.program.respond(receipt.reply)).toEqual({
            ...receipt.winner,
            duplicate: true,
          });
          expect((yield* fresh.journal.read()).frontier.position).toBe(3);
          expect(yield* fresh.program.run()).toEqual({
            state: "completed",
            value: { ok: true, value: "SEA:2b" },
          });
          const history = (yield* fresh.journal.read()).history;
          const entries = yield* history.read(3, 2);
          expect(entries.map((e) => e.sequence)).toEqual([3, 4]);
          for (const entry of entries) {
            expect(entry.outcome).toMatchObject({ value: { resolution: receipt.winner.receipt } });
          }
          expect(yield* fresh.program.respond(receipt.reply)).toEqual({
            ...receipt.winner,
            duplicate: true,
          });
        }).result;
        expect(requests).toEqual(["SEA"]);
      },
    );

    for (const readSecond of [false, true]) {
      it(
        runtime.name +
          "/" +
          backend +
          ": cancellation protects the whole active owner; observe B = " +
          readSecond,
        async () => {
          const store = storage<{ ok: true; value: boolean } | { ok: false; error: "declined" }>(
            approval.id,
          );
          function bind(open: typeof store.open) {
            const journal = open();
            const program = createProgram(runtime, approval, {
              journal,
              revision: "mask/v1",
              matches: isDeepStrictEqual,
              compose({ deferred, send }, scope) {
                return function* (to, input) {
                  const a = yield* deferred(to);
                  const b = yield* deferred(to);
                  yield send(to, { request: input, replyTo: a.address });
                  yield send(to, { request: input, replyTo: b.address });
                  const answer = yield* scope.critical(function* () {
                    const first = yield* a;
                    return readSecond ? yield* b : first;
                  });
                  throw new Error("unprotected continuation after cancellation: " + answer.ok);
                };
              },
            });
            return { journal, program };
          }
          const first = bind(store.open);
          const [a, b] = await runtime.start(function* () {
            const wait = yield* first.program.start("PO-2");
            if (wait.state !== "waiting") {
              throw new Error(wait.state);
            }
            const open = yield* first.program.available();
            expect(open.map((item) => item.blocking)).toEqual([true, false]);
            yield* first.journal.cancellation.request(wait.pending.id, "cancel");
            expect(yield* first.program.available()).toEqual(open);
            return open.map((item) => ({
              grant: item.grant,
              outcome: { ok: true as const, value: true },
            }));
          }).result;
          const second = bind(store.reopen);
          await runtime.start(function* () {
            yield* second.program.respond(a!);
            if (readSecond) {
              expect(yield* second.program.run()).toMatchObject({
                state: "waiting",
                grant: b!.grant,
              });
              yield* second.program.respond(b!);
            }
            expect(yield* second.program.run()).toMatchObject({
              state: "cancelled",
              reason: "cancel",
              failure: undefined,
            });
            expect(yield* second.program.available()).toEqual([]);
            expect((yield* second.program.respond(a!)).duplicate).toBe(true);
          }).result;
          if (!readSecond) {
            await expect(runtime.start(() => second.program.respond(b!)).result).rejects.toThrow(
              "closed",
            );
          }
        },
      );
    }

    it(
      runtime.name +
        "/" +
        backend +
        ": a compact exchange nested in cleanup survives a second cancellation",
      async () => {
        const store = storage<{ ok: true; value: boolean } | { ok: false; error: "declined" }>(
          approval.id,
        );
        function bind(open: typeof store.open) {
          const journal = open();
          const program = createProgram(runtime, approval, {
            journal,
            revision: "protected/v1",
            matches: isDeepStrictEqual,
            compose({ exchange }, scope) {
              return function* (to, input) {
                yield* scope.ensure(function* () {
                  yield* exchange(to, input);
                  throw new Error("cleanup failed");
                });
                return yield* exchange(to, input);
              };
            },
          });
          return { program, journal };
        }
        const { program, journal } = bind(store.open);
        const body = await runtime.start(() => program.start("PO-3")).result;
        if (body.state !== "waiting") {
          throw new Error(body.state);
        }
        const cleanup = await runtime.start(function* () {
          yield* journal.cancellation.request(body.pending.id, "first");
          expect(yield* program.available()).toEqual([]);
          const next = yield* program.run();
          expect(next).toMatchObject({
            state: "waiting",
            pending: { scope: { phase: "cleanup" } },
          });
          return next;
        }).result;
        if (cleanup.state !== "waiting") {
          throw new Error(cleanup.state);
        }
        const fresh = bind(store.reopen);
        await runtime.start(function* () {
          yield* fresh.journal.cancellation.request(body.pending.id, "second");
          yield* fresh.program.respond({
            grant: cleanup.grant,
            outcome: { ok: true, value: true },
          });
          expect(yield* fresh.program.run()).toMatchObject({
            state: "cancelled",
            reason: "first",
            failure: expect.stringContaining("cleanup failed"),
          });
        }).result;
      },
    );

    for (const disposition of ["equal", "conflict", "revoked", "withdrawn", "unread"] as const) {
      it(runtime.name + "/" + backend + ": a held validator loses to " + disposition, async () => {
        let entered!: () => void;
        const validating = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let held = true;
        const checks: string[] = [];
        const decision = defineEffect({
          key: "review/decision",
          context: z.string(),
          response: {
            "~standard": {
              version: 1,
              vendor: "approval",
              async validate(raw: unknown) {
                const code = z.string().parse(raw);
                checks.push(code);
                if (held) {
                  held = false;
                  entered();
                  await gate;
                }
                return { value: code.toLowerCase() };
              },
            },
          },
        });
        const review = defineFunction({
          id: "review",
          input: z.string(),
          requires: { approve: { decision } },
          *run(order, ctx) {
            return yield* ctx.approve.decision(order);
          },
        });
        const store = storage<{ ok: true; value: string } | { ok: false; error: unknown }>(
          review.id,
        );
        let allowed = true;
        const bind = (limited = false, revision = "v1") =>
          createProgram(runtime, review, {
            journal: store.open(),
            matches: isDeepStrictEqual,
            revision,
            authorize(action) {
              if (limited && !allowed && action === "reply") {
                throw new Error("Revoked");
              }
            },
            compose({ deferred, send }) {
              return function* (to, input) {
                const first = yield* deferred(to);
                const second = yield* deferred(to);
                yield send(to, { request: input, replyTo: first.address });
                yield send(to, { request: input, replyTo: second.address });
                // Deliberately abandon the first resource on exit.
                return yield* second;
              };
            },
          });
        const program = bind();
        await runtime.start(() => program.start("PO")).result;
        const [a, b] = await runtime.start(() => program.available()).result;
        expect(a?.blocking).toBe(false);
        expect(b?.blocking).toBe(true);
        const reply = { grant: a!.grant, outcome: { ok: true as const, value: "YES" } };
        const finish = async () => {
          await runtime.start(() => program.respond({ ...reply, grant: b!.grant })).result;
          expect(await runtime.start(() => program.run()).result).toEqual({
            state: "completed",
            value: { ok: true, value: "yes" },
          });
        };
        const slow = runtime.start(() => bind(true).respond(reply));
        onTestFinished(async () => {
          release();
          await slow.cancel();
        });
        const settled = slow.result.then(
          (receipt) => ({ receipt }),
          (error) => ({ error }),
        );
        await Promise.race([
          validating,
          settled.then(() => {
            throw new Error("Expected validation");
          }),
        ]);
        if (disposition === "revoked" || disposition === "withdrawn") {
          if (disposition === "revoked") {
            allowed = false;
          } else {
            await finish();
          }
          release();
          expect(await settled).toHaveProperty("error");
          if (disposition === "revoked") {
            expect(await runtime.start(() => program.available()).result).toHaveLength(2);
            await finish();
          }
          return;
        }
        const winner =
          disposition === "conflict"
            ? { ...reply, outcome: { ok: true as const, value: "yes" } }
            : reply;
        const receipt = await runtime.start(() => program.respond(winner)).result;
        if (disposition === "unread") {
          await finish();
        }
        release();
        if (disposition === "conflict") {
          expect(await settled).toHaveProperty("error");
        } else {
          expect(await settled).toEqual({ receipt: { ...receipt, duplicate: true } });
        }
        if (disposition !== "unread") {
          await finish();
        }
        const before = [...checks];
        const upgraded = bind(false, "v2");
        expect(await runtime.start(() => upgraded.respond(winner)).result).toEqual({
          ...receipt,
          duplicate: true,
        });
        expect(checks).toEqual(before);
        const { history } = await runtime.start(() => store.open().read()).result;
        const entries = await runtime.start(() => history.read(0, history.end.position)).result;
        expect(
          entries.filter(
            (entry) =>
              entry.outcome.ok &&
              typeof entry.outcome.value === "object" &&
              entry.outcome.value &&
              "resolution" in entry.outcome.value,
          ),
        ).toHaveLength(1);
      });
    }

    it(
      runtime.name +
        "/" +
        backend +
        ": the same approval program supports a policy and an order activity",
      async () => {
        const manager = approval.requires.approve.manager;
        const placeOrder = defineEffect({
          key: "orders/place",
          context: z.string(),
          response: z.string(),
        });
        const reviewed: string[] = [];
        const audit = defineEffect({
          key: "orders/audit",
          context: z.string(),
          response: z.string(),
        });
        const purchase = defineFunction({
          id: "purchase",
          input: z.string(),
          requires: { approve: { manager }, activities: { placeOrder, audit } },
          *run(input, ctx) {
            const result = yield* ctx.approve.manager(input);
            if (!result.ok || !result.value) {
              return "declined";
            }
            const order = yield* ctx.activities.placeOrder(input);
            if (!order.ok) {
              throw new Error("Order failure");
            }
            return order.value;
          },
        });
        const orders: string[] = [];
        const installations: boolean[] = [];
        const bind = (open: ReturnType<typeof storage<string>>["open"], policy: boolean) =>
          createProgram(runtime, purchase, {
            journal: open(),
            revision: "purchase/1",
            // A decorator composes the selected implementation, including
            // a service. The purchase body does not choose the manager binding.
            compose({ exchange }) {
              return function* (to, input) {
                if (to.id === manager.id) {
                  yield* exchange(audit, "review:" + String(input));
                }
                return yield* exchange(to, input);
              };
            },
            matches: isDeepStrictEqual,
            *configure(effects) {
              installations.push(policy);
              yield* effects.provide(audit, (event) => {
                reviewed.push(event);
                return event;
              });
              if (policy) {
                yield* effects.provide(manager, () => true);
              }
              yield* effects.provide(placeOrder, (input) => {
                orders.push(input);
                return "placed:" + input;
              });
            },
          });
        const live = storage<string>(purchase.id);
        const first = bind(live.open, false);
        const wait = await runtime.start(() => first.start("PO-A")).result;
        if (wait.state !== "waiting") {
          throw new Error(wait.state);
        }
        await expect(runtime.start(() => bind(live.open, true).run()).result).rejects.toThrow(
          "Incompatible program binding",
        );
        const decline = { grant: wait.grant, outcome: { ok: false as const, error: "declined" } };
        await expect(
          runtime.start(() => bind(live.open, true).respond(decline)).result,
        ).rejects.toThrow("Incompatible program binding");
        expect(await runtime.start(() => first.available()).result).toMatchObject([
          { grant: wait.grant },
        ]);
        const receipt = await runtime.start(() => first.respond(decline)).result;
        expect(receipt.duplicate).toBe(false);
        expect(await runtime.start(() => bind(live.reopen, false).run()).result).toMatchObject({
          state: "completed",
          value: "declined",
        });
        installations.length = 0;
        expect(await runtime.start(() => bind(live.open, true).respond(decline)).result).toEqual({
          ...receipt,
          duplicate: true,
        });
        expect(installations).toEqual([]);
        const automated = bind(storage<string>(purchase.id).open, true);
        expect(await runtime.start(() => automated.start("PO-B")).result).toMatchObject({
          state: "completed",
          value: "placed:PO-B",
        });
        expect(orders).toEqual(["PO-B"]);
        expect(reviewed).toEqual(["review:PO-A", "review:PO-B"]);
      },
    );

    it(
      runtime.name + "/" + backend + ": an independent approval framework uses a declared exchange",
      async () => {
        const store = storage<{ ok: true; value: boolean } | { ok: false; error: "declined" }>(
          approval.id,
        );
        const bind = (open: typeof store.open) =>
          createProgram(runtime, approval, {
            journal: open(),
            matches: isDeepStrictEqual,
            revision: "policy/v1",
          });
        const first = bind(store.open);
        const wait = await runtime.start(() => first.start("PO-1")).result;
        if (wait.state !== "waiting") {
          throw new Error(wait.state);
        }
        const second = bind(store.reopen);
        await expect(
          runtime.start(() =>
            second.respond({ grant: wait.grant, outcome: { ok: false, error: "invalid" } }),
          ).result,
        ).rejects.toThrow("schema rejected");
        expect(await runtime.start(() => second.available()).result).toHaveLength(1);
        const reply = { grant: wait.grant, outcome: { ok: true as const, value: true } };
        const receipt = await runtime.start(() => second.respond(reply)).result;
        expect(receipt.duplicate).toBe(false);
        expect(receipt).not.toHaveProperty("entry");
        expect(await runtime.start(() => second.respond(reply)).result).toEqual({
          ...receipt,
          duplicate: true,
        });
        expect(await runtime.start(() => second.run()).result).toEqual({
          state: "completed",
          value: { ok: true, value: true },
        });
      },
    );

    it(
      runtime.name +
        "/" +
        backend +
        ": the tool framework uses the same exchange, with a transformed input",
      async () => {
        const store = storage<{ ok: true; value: string } | { ok: false; error: unknown }>(
          reservation.id,
        );
        const bind = (open: typeof store.open) =>
          createToolSession(runtime, reservation, { journal: open(), matches: isDeepStrictEqual });
        const wait = await runtime.start(() => bind(store.open).start("SEA")).result;
        if (wait.state !== "waiting") {
          throw new Error(wait.state);
        }
        const second = bind(store.reopen);
        const receipt = await runtime.start(() =>
          second.respond(wait.grant, { ok: true, value: "2B" }),
        ).result;
        expect(receipt).not.toHaveProperty("entry");
        expect(await runtime.start(() => second.run()).result).toEqual({
          state: "completed",
          value: { ok: true, value: "SEA:2b" },
        });
      },
    );
  }
});
