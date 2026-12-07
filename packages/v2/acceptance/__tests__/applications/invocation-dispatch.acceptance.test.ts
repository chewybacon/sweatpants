import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import {
  createToolHost,
  defineTool,
  type InvocationStep,
  type ToolHostOptions,
} from "@sweatpan.ts/tools";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}
function question(step: InvocationStep<unknown>) {
  if (step.done || step.interactions.length !== 1) {
    throw new Error("Expected one observed question");
  }
  return step.interactions[0]!;
}
const move = { ok: true as const, value: { position: 4 } };
forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  function databasePath() {
    const dir = mkdtempSync(join(tmpdir(), "invocation-dispatch-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, "store.sqlite");
  }
  function rig(configure?: ToolHostOptions<Y>["configure"], path = databasePath()) {
    return createToolHost(runtime, {
      name: "dispatch",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(path)),
      configure,
    });
  }
  it(`${runtime.name}: mutating a returned wait cannot redirect the resolved driver`, async () => {
    const runs: string[] = [];
    const host = rig(function* ({ hosting, journal }) {
      yield* hosting.around({
        *run(args, next) {
          runs.push(journal.id);
          return yield* next(...args);
        },
      });
    });
    await runtime.start(function* () {
      const a = yield* host.drive(playTtt, "A", {});
      const b = yield* host.drive(playTtt, "B", {});
      yield* b.operations.next();
      const before = yield* host.operations.read(playTtt, "B");
      const first = question(yield* a.operations.next());
      Object.assign(first.target, { execution: "B" });
      runs.length = 0;
      expect(question(yield* a.operations.next())).toEqual({
        ...first,
        target: { execution: "A", program: playTtt.id },
      });
      expect(runs).toEqual(["A"]);
      expect(yield* host.operations.read(playTtt, "B")).toEqual(before);
    }).result;
  });
  it(`${runtime.name}: public next excludes a valid answer during middleware unwind`, async () => {
    const host = rig();
    const waiting = gate<ReturnType<typeof question>>();
    const release = gate<void>();
    await runtime.start(function* () {
      const driver = yield* host.drive(playTtt, "A", {});
      yield* runtime.all([
        function* () {
          yield* driver.around({
            *next(args, next) {
              const result = yield* next(...args);
              waiting.resolve(question(result));
              yield* runtime.fromPromise(() => release.promise);
              return result;
            },
          });
          yield* driver.operations.next();
        },
        function* () {
          const q = yield* runtime.fromPromise(() => waiting.promise);
          try {
            const rejected = yield* runtime.composition.catchError(
              () => driver.operations.next({ ...q, outcome: move }),
              function* (error) {
                return error;
              },
            );
            expect(rejected).toMatchObject({ code: "CONCURRENT_STEP" });
            expect(yield* host.operations.interactions(playTtt, "A")).toEqual([q]);
          } finally {
            release.resolve();
          }
        },
      ]);
      const q = yield* runtime.fromPromise(() => waiting.promise);
      expect(question(yield* driver.operations.next({ ...q, outcome: move })).grant).not.toEqual(
        q.grant,
      );
    }).result;
  });
  it(`${runtime.name}: an unresolved driver pins its response before delegating resolution`, async () => {
    const host = rig();
    const resolving = gate<void>();
    const release = gate<void>();
    await runtime.start(function* () {
      const competitor = yield* host.drive(playTtt, "A", {});
      const q1 = question(yield* competitor.operations.next());
      const response = {
        ...q1,
        target: { ...q1.target },
        grant: { ...q1.grant },
        outcome: { ...move },
      };
      const fresh = yield* host.drive(playTtt, "A", {});
      yield* host.around({
        *resolve(args, next) {
          resolving.resolve();
          yield* runtime.fromPromise(() => release.promise);
          return yield* next(...args);
        },
      });
      yield* runtime.all([
        function* () {
          const q = question(yield* fresh.operations.next(response));
          expect(q.grant).toEqual(response.grant);
        },
        function* () {
          yield* runtime.fromPromise(() => resolving.promise);
          try {
            const q2 = question(yield* competitor.operations.next({ ...q1, outcome: move }));
            Object.assign(response.grant, q2.grant);
            response.target.program = "not-the-game";
            response.outcome.value = { position: 99 };
          } finally {
            release.resolve();
          }
        },
      ]);
      expect(yield* host.operations.interactions(playTtt, "A")).toMatchObject([
        { grant: response.grant, request: { input: { seat: "O" } } },
      ]);
    }).result;
  });
  it(`${runtime.name}: root waiting projects the run result without scanning`, async () => {
    const host = rig();
    await runtime.start(function* () {
      yield* host.around({
        *interactions() {
          throw new Error("unexpected scan");
        },
      });
      const driver = yield* host.drive(playTtt, "A", {});
      expect(question(yield* driver.operations.next()).target.execution).toBe("A");
    }).result;
  });
  it(`${runtime.name}: declared child routing applies to every run unless configure overrides child`, async () => {
    const leaf = defineTool("dispatch/leaf")
      .parameters(z.string())
      .execute(function* () {
        return "body";
      });
    const parent = defineTool("dispatch/parent")
      .parameters(z.string())
      .capabilities({ leaf })
      .execute(function* (s, ctx) {
        return yield* ctx.call.leaf(s);
      });
    const path = databasePath();
    const host = rig(function* ({ effects, hosting, journal }) {
      if (journal.id === "override") {
        yield* hosting.around({
          *child() {
            return undefined;
          },
        });
      }
      yield* effects.install(leaf, function* () {
        return { ok: true, value: "handler" };
      });
    }, path);
    await runtime.start(function* () {
      const declared = yield* host.drive(parent, "declared", "hi");
      expect(yield* declared.operations.next()).toMatchObject({
        done: true,
        state: "completed",
        value: "body",
      });
      const override = yield* host.drive(parent, "override", "hi");
      expect(yield* override.operations.next()).toMatchObject({
        done: true,
        state: "completed",
        value: "handler",
      });
      const interrupted = yield* host.drive(parent, "run", "hi");
      let interrupt = true;
      const stop = new Error("stop after admission, before child dispatch");
      yield* host.around({
        *run(args, next) {
          if (interrupt) {
            interrupt = false;
            throw stop;
          }
          return yield* next(...args);
        },
      });
      expect(
        yield* runtime.composition.catchError(
          () => interrupted.operations.next(),
          function* (error) {
            return error;
          },
        ),
      ).toBe(stop);
      expect(yield* host.operations.run(parent, "run")).toMatchObject({
        state: "completed",
        value: "body",
      });
    }).result;
  });
  it(`${runtime.name}: host middleware receives a detached reply before delegation`, async () => {
    const host = rig();
    await runtime.start(function* () {
      const driver = yield* host.drive(playTtt, "game", {});
      const interaction = question(yield* driver.operations.next());
      const payload = { position: 4 };
      const reply = {
        target: { ...interaction.target },
        grant: { ...interaction.grant },
        outcome: { ok: true as const, value: payload },
      };
      yield* host.around({
        *respond(args, next) {
          reply.target.execution = "foreign";
          reply.grant.resolutionId = "foreign";
          payload.position = 99;
          reply.outcome.value = { position: 88 };
          return yield* next(...args);
        },
      });
      const accepted = yield* host.operations.respond(playTtt, "game", reply);
      expect(accepted.entry.outcome).toEqual({ ok: true, value: move });
    }).result;
  });
  it(`${runtime.name}: a yielded run stays stopped even while an interaction is open`, async () => {
    const host = rig();
    await runtime.start(function* () {
      const driver = yield* host.drive(playTtt, "yielded", {});
      const first = yield* driver.operations.next();
      if (first.done || first.state !== "waiting") {
        throw new Error("Expected initial wait");
      }
      yield* host.around({
        *run() {
          return { state: "yielded" as const, reason: "budget", detail: "step-limit" };
        },
      });
      const stopped = yield* driver.operations.next();
      expect(stopped).toEqual({
        done: false,
        state: "stopped",
        stop: { state: "yielded", reason: "budget", detail: "step-limit" },
        interactions: first.interactions,
      });
    }).result;
  });
  it(`${runtime.name}: malformed outcomes and schema rejections fail respond with REPLY_INVALID`, async () => {
    const host = rig();
    await runtime.start(function* () {
      const driver = yield* host.drive(playTtt, "bad-reply", {});
      const interaction = question(yield* driver.operations.next());
      const missingValue = yield* runtime.composition.catchError(
        () =>
          host.operations.respond(playTtt, "bad-reply", {
            grant: interaction.grant,
            outcome: { ok: true } as unknown as { ok: true; value: unknown },
          }),
        function* (error) {
          return error;
        },
      );
      expect(missingValue).toMatchObject({ code: "REPLY_INVALID" });
      const badSchema = yield* runtime.composition.catchError(
        () =>
          host.operations.respond(playTtt, "bad-reply", {
            grant: interaction.grant,
            outcome: { ok: true, value: { position: "not-a-number" } },
          }),
        function* (error) {
          return error;
        },
      );
      expect(badSchema).toMatchObject({ code: "REPLY_INVALID" });
      expect(yield* host.operations.interactions(playTtt, "bad-reply")).toEqual([interaction]);
    }).result;
  });
  for (const ingress of ["descendant command", "root command", "driver"] as const) {
    it(`${runtime.name}: ${ingress} validates and commits only the original grant`, async () => {
      const entered = gate<void>();
      const release = gate<void>();
      let hold = true;
      const ask = defineEffect({
        key: "dispatch/ask",
        context: z.string(),
        response: z.string().refine(async () => {
          if (hold) {
            hold = false;
            entered.resolve();
            await release.promise;
          }
          return true;
        }),
      });
      const leaf = defineTool("dispatch/questions")
        .parameters(z.string())
        .elicits({ ask })
        .execute(function* (input, ctx) {
          yield* ctx.ask.ask(input);
          return yield* ctx.ask.ask("next");
        });
      const root = defineTool("dispatch/root")
        .parameters(z.string())
        .capabilities({ leaf })
        .execute(function* (input, ctx) {
          return yield* ctx.call.leaf(input);
        });
      const host = rig();
      const tool = ingress === "descendant command" ? root : leaf;
      const acquire = () =>
        ingress === "descendant command"
          ? host.drive(root, "A", "first")
          : host.drive(leaf, "A", "first");
      await runtime.start(function* () {
        const driver = yield* acquire();
        const q1 = question(yield* driver.operations.next());
        const response = {
          target: { ...q1.target },
          grant: { ...q1.grant },
          outcome: { ok: true as const, value: "answer" },
        };
        const competitor = yield* acquire();
        yield* runtime.all([
          function* () {
            if (ingress === "descendant command") {
              yield* host.operations.respond(root, "A", response);
            } else if (ingress === "root command") {
              yield* host.operations.respond(leaf, "A", response);
            } else {
              yield* driver.operations.next(response);
            }
          },
          function* () {
            yield* runtime.fromPromise(() => entered.promise);
            try {
              const q2 = question(
                yield* competitor.operations.next({ ...q1, outcome: response.outcome }),
              );
              expect(q2.grant).not.toEqual(q1.grant);
              Object.assign(response.grant, q2.grant);
              response.target.program = "wrong";
              response.outcome.value = "corrupted";
            } finally {
              release.resolve();
            }
          },
        ]);
        expect(yield* host.operations.interactions(tool, "A")).toMatchObject([
          { grant: response.grant, request: { input: "next" } },
        ]);
      }).result;
    });
  }
});
