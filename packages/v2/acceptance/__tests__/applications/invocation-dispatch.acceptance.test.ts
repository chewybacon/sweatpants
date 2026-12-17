import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import type { Runtime } from "@sweatpan.ts/runtime";
import {
  createToolHost,
  defineTool,
  unwrap,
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
    const host = rig(function* ({ host, journal }) {
      yield* host.around({
        *run(args, next) {
          runs.push(journal.id);
          return yield* next(...args);
        },
      });
    });
    await runtime.start(function* () {
      const a = yield* host.drive(playTtt, "A", { input: {} });
      const b = yield* host.drive(playTtt, "B", { input: {} });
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
      const driver = yield* host.drive(playTtt, "A", { input: {} });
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
  it(`${runtime.name}: root waiting projects the current submission inventory`, async () => {
    const host = rig();
    await runtime.start(function* () {
      yield* host.around({
        *interactions(args, next) {
          const items = yield* next(...args);
          expect(items).toMatchObject([{ blocking: true }]);
          return items;
        },
      });
      const driver = yield* host.drive(playTtt, "A", { input: {} });
      expect(question(yield* driver.operations.next()).target.execution).toBe("A");
    }).result;
  });
  it(`${runtime.name}: declared child routing cannot be replaced with ordinary delivery`, async () => {
    const leaf = defineTool("dispatch/leaf")
      .parameters(z.string())
      .execute(function* () {
        return "body";
      });
    const parent = defineTool("dispatch/parent")
      .parameters(z.string())
      .capabilities({ leaf })
      .execute(function* (s, ctx) {
        return yield* unwrap(ctx.call.leaf(s));
      });
    const path = databasePath();
    const host = rig(function* ({ effects, host, journal }) {
      if (journal.id === "override") {
        yield* host.around({
          *child() {
            return undefined;
          },
        });
      }
      yield* effects.api(leaf).install({
        *handle() {
          return { ok: true, value: "handler" };
        },
      });
    }, path);
    await runtime.start(function* () {
      const declared = yield* host.drive(parent, "declared", { input: "hi" });
      expect(yield* declared.operations.next()).toMatchObject({
        done: true,
        state: "completed",
        value: "body",
      });
      const override = yield* host.drive(parent, "override", { input: "hi" });
      const bypass = yield* runtime.composition.catchError(
        () => override.operations.next(),
        function* (error) {
          return error;
        },
      );
      expect(bypass).toEqual(new Error("A durable call requires an owned route"));
      const interrupted = yield* host.drive(parent, "run", { input: "hi" });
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
      expect(yield* host.operations.run(parent, "run")).toEqual({
        done: true,
        state: "completed",
        value: "body",
      });
    }).result;
  });
  it(`${runtime.name}: a yielded run stays stopped even while an interaction is open`, async () => {
    let budget = false;
    const host = rig(function* ({ host }) {
      yield* host.around({
        *run(args, next) {
          if (budget) {
            return { state: "yielded" as const, reason: "budget", detail: "step-limit" };
          }
          return yield* next(...args);
        },
      });
    });
    await runtime.start(function* () {
      const driver = yield* host.drive(playTtt, "yielded", { input: {} });
      const first = yield* driver.operations.next();
      if (first.done || first.state !== "waiting") {
        throw new Error("Expected initial wait");
      }
      budget = true;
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
      const driver = yield* host.drive(playTtt, "bad-reply", { input: {} });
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
});
