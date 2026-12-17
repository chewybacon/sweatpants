import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { defineEffect, type CapabilityRequest } from "@sweatpan.ts/core";
import {
  createToolHost,
  defineTool,
  unwrap,
  type ToolStorage,
  type ToolHostOptions,
} from "@sweatpan.ts/tools";
import { createMemoryJournalStore } from "@sweatpan.ts/storage-memory";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { createNodeWorkerPlacement } from "@sweatpan.ts/execution-worker/node";
import { indexInvocationTools, createToolSession } from "@sweatpan.ts/tools/internal";
import type { Runtime } from "@sweatpan.ts/runtime";
import { forEachRuntime } from "../runtime/assembly.ts";

const chooseSeat = defineEffect({
  key: "choose/1",
  context: z.string(),
  response: z.object({ seat: z.string() }),
  resolve: (flight, reply) => flight + ":" + reply.seat,
});
const ticket = defineEffect({ key: "ticket/1", context: z.string(), response: z.number() });

function booking(normalize: (input: string) => Promise<string>) {
  const reserveSeat = defineTool("reserve-seat/1")
    .parameters(z.string().transform(async (input) => ({ flight: await normalize(input) })))
    .elicits({ chooseSeat })
    .execute(function* ({ flight }, ctx) {
      return yield* unwrap(ctx.elicit.chooseSeat(flight));
    });
  const bookFlight = defineTool("book-flight/1")
    .parameters(z.string())
    .capabilities({ reserveSeat, alias: reserveSeat, ticket })
    .execute(function* (flight, ctx) {
      const seat = yield* unwrap(ctx.call.alias(flight));
      return yield* unwrap(ctx.call.ticket(seat));
    });
  return { reserveSeat, bookFlight };
}

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

it("indexes shared declarations once without merging exposure-specific contracts", () => {
  const { bookFlight, reserveSeat } = booking(async () => {
    throw new Error("Discovery ran admission");
  });
  const other = defineTool("other/1")
    .parameters(z.string())
    .capabilities({ reserveSeat })
    .execute(function* () {
      throw new Error("Discovery ran the body");
    });
  const unrelated = defineTool("unrelated/1")
    .parameters(z.string())
    .execute(function* () {
      return 1;
    });
  const graph = indexInvocationTools([bookFlight, other, unrelated]);
  expect([...graph.tools.keys()]).toEqual([bookFlight.id, reserveSeat.id, other.id, unrelated.id]);
  expect([...graph.reachable(other)]).toEqual([other, reserveSeat]);
  expect([...graph.reachable(unrelated)]).toEqual([unrelated]);
  expect(graph.tools.get(reserveSeat.id)?.elicits.chooseSeat).toBe(chooseSeat);
  const duplicate = booking(async (s) => s);
  expect(() => indexInvocationTools([other, duplicate.bookFlight])).toThrow(
    /Conflicting authored tool/,
  );
});

const explicit = { fallback: "none", revision: "rehearsal/1" } as const;
const local = { kind: "owned", revision: "local/1" } as const;

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  function fixture(kind: "memory" | "sqlite", normalize = async (flight: string) => flight.trim()) {
    const { bookFlight, reserveSeat } = booking(normalize);
    const memory = createMemoryJournalStore<unknown, CapabilityRequest, unknown, string>({
      program: bookFlight.id,
      equals: isDeepStrictEqual,
    });
    const dir = mkdtempSync(join(tmpdir(), "booking-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const storage: ToolStorage<Y> =
      kind === "memory"
        ? {
            matches: isDeepStrictEqual,
            *acquire() {
              return memory;
            },
          }
        : sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "store.sqlite")));
    const issued: string[] = [];
    const execution = memory.id;
    function host(options: Partial<ToolHostOptions<Y>> = {}) {
      return createToolHost(runtime, { name: "travel", storage, ...options });
    }
    function select(revision: string, routing: ToolHostOptions<Y>["routing"] = explicit) {
      return host({
        routing,
        *configure({ effects }) {
          yield* effects.install(reserveSeat, { kind: "owned", revision });
          yield* effects.provide(ticket, (seat) => issued.push(seat));
        },
      });
    }
    return { storage, host, select, issued, bookFlight, reserveSeat, execution };
  }

  it(`${runtime.name}: a completed call replays but a new native call selects the current policy`, async () => {
    const { host, reserveSeat, execution, issued } = fixture("sqlite");
    const itinerary = defineTool("trip/1")
      .parameters(z.string())
      .elicits({ chooseSeat })
      .capabilities({ reserveSeat, ticket })
      .execute(function* (route, ctx) {
        const first = yield* unwrap(ctx.call.reserveSeat(route));
        yield* unwrap(ctx.call.ticket(first));
        const second = yield* unwrap(ctx.elicit.chooseSeat("next"));
        return yield* unwrap(ctx.call.reserveSeat(second));
      });
    function deploy(revision: string) {
      return host({
        routing: { ...explicit, revision },
        *configure({ effects }) {
          yield* effects.install(reserveSeat, { kind: "owned", revision });
          yield* effects.provide(ticket, (value) => issued.push(revision + ":" + value));
        },
      });
    }
    const first = deploy("first");
    const step = await runtime.start(() => first.operations.invoke(itinerary, execution, "A"))
      .result;
    if (step.state !== "waiting") {
      throw new Error("Missing first wait");
    }
    const question = step.interactions[0];
    const between = await runtime.start(function* () {
      yield* first.operations.respond(itinerary, execution, {
        ...question,
        outcome: { ok: true, value: { seat: "1A" } },
      });
      return yield* first.operations.run(itinerary, execution);
    }).result;
    if (between.state !== "waiting") {
      throw new Error("Missing parent wait");
    }
    const current = deploy("second");
    const next = await runtime.start(function* () {
      yield* current.operations.respond(itinerary, execution, {
        ...between.interactions[0],
        outcome: { ok: true, value: { seat: "B" } },
      });
      return yield* current.operations.run(itinerary, execution);
    }).result;
    expect(next).toMatchObject({
      state: "waiting",
      interactions: [{ request: { input: "next:B" } }],
    });
    await expect(
      runtime.start(() => first.operations.run(itinerary, execution)).result,
    ).rejects.toThrow(/incompatible/i);
    expect(issued).toEqual(["first:A:1A"]);
  });

  it(`${runtime.name}: explicit local and scoped worker selections survive reopen`, async () => {
    const worker = createNodeWorkerPlacement(
      runtime,
      new URL("../../examples/programs/seat-worker.mjs", import.meta.url),
    );
    for (const mode of ["local", "inner", "outer", "default", "automatic"] as const) {
      const { host, reserveSeat, execution, bookFlight, issued } = fixture("sqlite");
      const open = () =>
        host({
          placement: worker,
          routing: { fallback: "authored", revision: "worker/1" },
          *configure({ effects, host: session, tool }) {
            yield* effects.provide(ticket, (seat) => issued.push(seat));
            if (mode === "automatic") {
              if (tool === reserveSeat) {
                yield* effects.provide(chooseSeat, () => ({ seat: "3C" }));
              }
              return;
            }
            if (tool !== bookFlight || mode === "default") {
              return;
            }
            yield* effects.install(reserveSeat, local);
            const inner = { kind: "owned", revision: "worker/2", placement: worker } as const;
            if (mode === "inner") {
              yield* session.around({
                child([pending], next) {
                  return runtime.composition.scoped(function* () {
                    yield* effects.install(reserveSeat, inner);
                    return yield* next(pending);
                  });
                },
              });
            } else if (mode === "outer") {
              yield* runtime.composition.scoped(() => effects.install(reserveSeat, inner));
            }
          },
        });
      const first = await runtime.start(() =>
        open().operations.invoke(bookFlight, execution, " Y "),
      ).result;
      if (mode === "automatic") {
        expect(first).toMatchObject({ state: "completed" });
        expect(issued).toEqual(["worker:Y:3C"]);
        continue;
      }
      if (first.state !== "waiting") {
        throw new Error("Expected a seat wait");
      }
      const { request, target, grant } = first.interactions[0];
      const flight = mode === "inner" || mode === "default" ? "worker:Y" : "Y";
      expect(request.input).toBe(flight);
      const resumed = open();
      await runtime.start(function* () {
        yield* resumed.operations.respond(bookFlight, execution, {
          target,
          grant,
          outcome: { ok: true, value: { seat: "2B" } },
        });
        return yield* resumed.operations.run(bookFlight, execution);
      }).result;
      expect(issued).toEqual([flight + ":2B"]);
    }
  });

  it(`${runtime.name}: a failing or ungranted selected worker cannot use the authored default`, async () => {
    const placement = createNodeWorkerPlacement(
      runtime,
      new URL("../../examples/programs/seat-worker.mjs", import.meta.url),
    );
    for (const input of ["failure", "denied"]) {
      const { host, reserveSeat, execution, bookFlight, issued } = fixture("memory");
      const selected = host({
        *configure({ effects }) {
          yield* effects.install(reserveSeat, { kind: "owned", revision: "worker/2", placement });
          yield* effects.provide(ticket, (seat) => issued.push(seat));
        },
      });
      await expect(
        runtime.start(() => selected.operations.invoke(bookFlight, execution, input)).result,
      ).rejects.toThrow(input === "failure" ? /Selected placement failed/ : /not granted/);
      expect(
        await runtime.start(() => selected.operations.interactions(bookFlight, execution)).result,
      ).toEqual([]);
      expect(issued).toEqual([]);
    }
  });

  it(`${runtime.name}: a bare session neither selects a child nor sends its request to a handler`, async () => {
    const { bookFlight, reserveSeat } = booking(async () => {
      throw new Error("Unexpected admission");
    });
    const storage = createMemoryJournalStore<number, CapabilityRequest, unknown, string>({
      program: bookFlight.id,
      equals: isDeepStrictEqual,
    });
    const session = createToolSession(runtime, bookFlight, {
      journal: storage.open(),
      matches: isDeepStrictEqual,
      *configure({ effects }) {
        yield* effects.api(reserveSeat).install({
          *handle() {
            throw new Error("Unexpected handler");
          },
        });
      },
    });
    await expect(runtime.start(() => session.start("B")).result).rejects.toThrow(
      /requires an owned route/,
    );
    const state = await runtime.start(() => session.read()).result;
    expect(state).not.toHaveProperty("occupied", true);
    expect(state).not.toHaveProperty("children", expect.anything());
  });

  it(`${runtime.name}: rejects untyped installations before creating work`, async () => {
    const { host, reserveSeat, bookFlight, execution } = fixture("memory");
    const bad: readonly [unknown, unknown][] = [
      [reserveSeat, { ...local, revision: " " }],
      [reserveSeat, { ...local, placement: {} }],
      [reserveSeat, { ...local, kind: "handler" }],
      [
        reserveSeat,
        function* () {
          return "no";
        },
      ],
      [ticket, local],
    ];
    for (const args of bad) {
      const invalid = host({
        *configure({ effects }) {
          yield* Reflect.apply(effects.install, effects, args);
        },
      });
      await expect(
        runtime.start(() => invalid.operations.invoke(bookFlight, execution, "A")).result,
      ).rejects.toThrow(/revision|placement|owned|handler/i);
      const admitted = await runtime.start(() => invalid.operations.read(bookFlight, execution))
        .result;
      expect(admitted).not.toHaveProperty("pending", expect.anything());
    }
  });

  for (const kind of ["memory", "sqlite"] as const) {
    it(`${runtime.name}/${kind}: interruption during validation leaves no child or partial selection`, async () => {
      const entered = barrier();
      const release = barrier();
      const { select, execution, bookFlight } = fixture(kind, async (input) => {
        entered.resolve();
        await release.promise;
        return input;
      });
      const attempt = runtime.start(() =>
        select("before").operations.invoke(bookFlight, execution, "X"),
      );
      const settled = attempt.result.catch(() => undefined);
      try {
        await entered.promise;
        await attempt.cancel();
      } finally {
        release.resolve();
        await settled;
      }
      const next = select("after");
      const state = await runtime.start(() => next.operations.read(bookFlight, execution)).result;
      expect(state).not.toHaveProperty("children", expect.anything());
      expect(
        await runtime.start(() => next.operations.run(bookFlight, execution)).result,
      ).toMatchObject({
        state: "waiting",
        interactions: [{ request: { input: "X" } }],
      });
    });

    it(`${runtime.name}/${kind}: an explicit-only root needs no binding; a missing child creates no delivery`, async () => {
      const { host, bookFlight, execution, reserveSeat, select, issued } = fixture(kind);
      const unbound = host({
        routing: explicit,
        *configure({ effects }) {
          yield* effects.api(reserveSeat).install({
            *handle() {
              throw new Error("wrong delivery");
            },
          });
        },
      });
      await expect(
        runtime.start(() => unbound.operations.invoke(bookFlight, execution, " A ")).result,
      ).rejects.toThrow(/missing.*binding/i);
      const stored = await runtime.start(() => unbound.operations.read(bookFlight, execution))
        .result;
      expect(stored).toMatchObject({
        status: "running",
        pending: { request: { effect: reserveSeat.id } },
      });
      expect(stored).not.toHaveProperty("children", expect.anything());
      const result = await runtime.start(() => select("v1").operations.run(bookFlight, execution))
        .result;
      expect(result).toMatchObject({
        state: "waiting",
        interactions: [{ request: { input: "A" } }],
      });
      expect(issued).toEqual([]);
    });

    it(`${runtime.name}/${kind}: changed choices cannot claim a wait or repeat normalization`, async () => {
      const inputs: string[] = [];
      const { select, host, bookFlight, execution, issued } = fixture(kind, async (input) => {
        inputs.push(input);
        return input.trim();
      });
      const first = await runtime.start(() =>
        select("v1").operations.invoke(bookFlight, execution, " B "),
      ).result;
      if (first.state !== "waiting") {
        throw new Error("Expected a seat");
      }
      const { target, grant } = first.interactions[0];
      const reply = { target, grant, outcome: { ok: true, value: { seat: "4A" } } } as const;
      await runtime.start(() => select("v1").operations.respond(bookFlight, execution, reply))
        .result;
      for (const changed of [
        select("v2"),
        select("v1", { ...explicit, revision: "other" }),
        select("v1", { ...explicit, fallback: "authored" }),
        host(),
      ]) {
        await expect(
          runtime.start(() => changed.operations.run(bookFlight, execution)).result,
        ).rejects.toThrow(/incompatible/i);
        expect(issued).toEqual([]);
      }
      expect(
        await runtime.start(() => select("v1").operations.run(bookFlight, execution)).result,
      ).toEqual({ done: true, state: "completed", value: 1 });
      expect(issued).toEqual(["B:4A"]);
      expect(inputs).toEqual([" B "]);
    });
  }

  for (const kind of ["memory", "sqlite"] as const) {
    for (const winner of ["left", "right", "same"] as const) {
      it(`${runtime.name}/${kind}: ${winner} binding survives concurrent acquisition and interruption before guest start`, async () => {
        const { host, storage, execution, select, bookFlight, issued } = fixture(kind);
        await runtime.start(() => host().operations.resolve(bookFlight, execution, { input: "X" }))
          .result;
        const admitted: string[] = [];
        function contender(revision: string) {
          const validating = barrier();
          const release = barrier();
          const candidate = booking(async (input) => {
            validating.resolve();
            await release.promise;
            return input.trim();
          });
          const driver = host({
            routing: explicit,
            *configure({ tool, journal, effects }) {
              yield* effects.install(candidate.reserveSeat, { kind: "owned", revision });
              if (tool === candidate.reserveSeat) {
                // Child configuration is after publication and before guest acquisition.
                admitted.push(journal.id);
                throw new Error("Interrupted after commit");
              }
            },
          });
          const task = runtime.start(() => driver.operations.run(candidate.bookFlight, execution));
          const result = task.result.catch((error: unknown) => error);
          return { validating: validating.promise, release: release.resolve, result };
        }
        const left = contender("left");
        const right = contender(winner === "same" ? "left" : "right");
        const [first, second] = winner === "right" ? [right, left] : [left, right];
        function readOwner() {
          return runtime.start(function* () {
            const journal = (yield* storage.acquire(execution, bookFlight.id)).open();
            const state = yield* journal.read();
            if (state.status !== "running" || !state.pending) {
              throw new Error("Missing parent boundary");
            }
            return yield* journal.readChildren(state.pending.id);
          }).result;
        }
        try {
          await Promise.all([first.validating, second.validating]);
          expect(await readOwner()).toEqual([]);
          first.release();
          expect(await first.result).toEqual(new Error("Interrupted after commit"));
          const links = await readOwner();
          expect(links).toMatchObject([
            { program: "reserve-seat/1", input: { flight: "X" }, binding: expect.any(String) },
          ]);
          const child = links[0]!.childId;
          expect(admitted).toEqual([child]);
          second.release();
          expect(await second.result).toMatchObject({
            message: expect.stringMatching(
              winner === "same" ? /Interrupted after commit/ : /incompatible/i,
            ),
          });
          expect(await readOwner()).toEqual(links);
          expect(admitted).toEqual(winner === "same" ? [child, child] : [child]);
          const resumed = select(winner === "same" ? "left" : winner);
          const step = await runtime.start(() => resumed.operations.run(bookFlight, execution))
            .result;
          if (step.state !== "waiting") {
            throw new Error("Seat was not resumed");
          }
          const { target, grant } = step.interactions[0];
          expect(target.execution).toBe(child);
          await runtime.start(function* () {
            yield* resumed.operations.respond(bookFlight, execution, {
              target,
              grant,
              outcome: { ok: true, value: { seat: "1A" } },
            });
            return yield* resumed.operations.run(bookFlight, execution);
          }).result;
          expect(issued).toEqual(["X:1A"]);
        } finally {
          left.release();
          right.release();
          await Promise.all([left.result, right.result]);
        }
      });
    }
  }

  it(`${runtime.name}: validates routing at assembly and rejects duplicate selections before execution`, async () => {
    const { host, reserveSeat, bookFlight, execution } = fixture("memory");
    expect(() => host({ routing: { ...explicit, revision: " " } })).toThrow(/revision/i);
    const duplicate = host({
      *configure({ effects }) {
        yield* effects.install(reserveSeat, local);
        yield* effects.install(bookFlight.capabilities.alias, local);
      },
    });
    await expect(
      runtime.start(() => duplicate.operations.invoke(bookFlight, execution, "A")).result,
    ).rejects.toThrow(/already installed/i);
  });
});
