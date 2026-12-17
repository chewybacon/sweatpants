import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { it, expect, onTestFinished } from "vitest";
import type { Runtime } from "@sweatpan.ts/runtime";
import { defineTool, unwrap, createToolHost } from "@sweatpan.ts/tools";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

const leaf = defineTool("iteration/leaf")
  .parameters(z.object({ value: z.number() }))
  .execute(function* ({ value }) {
    return value + 1;
  });
const middle = defineTool("iteration/middle")
  .parameters(z.object({ value: z.number() }))
  .capabilities({ leaf })
  .execute(function* (input, ctx) {
    return yield* unwrap(ctx.call.leaf(input));
  });
const root = defineTool("iteration/root")
  .parameters(z.object({ value: z.number() }))
  .capabilities({ middle })
  .execute(function* (input, ctx) {
    return yield* unwrap(ctx.call.middle(input));
  });

const gameParent = defineTool("iteration/game-parent")
  .parameters(z.object({}))
  .capabilities({ playTtt })
  .execute(function* (_, ctx) {
    return yield* unwrap(ctx.call.playTtt({}));
  });

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  it(`${runtime.name}: child stops retain hosting evidence and accept owned child answers`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "iteration-child-question-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const host = createToolHost(runtime, {
      name: "child-questions",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "store.sqlite"))),
    });
    await runtime.start(function* () {
      const driver = yield* host.drive(gameParent, "parent", { input: {} });
      const calls: string[] = [];
      yield* host.around({
        *run(args, next) {
          const result = yield* next(...args);
          calls.push(result.state);
          return result;
        },
        *interactions(args, next) {
          calls.push("discover");
          return yield* next(...args);
        },
      });
      const first = yield* driver.operations.next();
      // `run` projects the child stop by dispatching `interactions`, so both stay observable.
      expect(calls).toEqual(["discover", "waiting"]);
      if (first.done || !first.stop) {
        throw new Error("Expected child stop");
      }
      expect(first.stop.state).toBe("child");
      expect(first).not.toHaveProperty("blockers");
      const question = first.interactions[0]!;
      expect(question.target.program).toBe(playTtt.id);
      expect(question.key).toBe("pickMove");
      const other = yield* host.drive(gameParent, "other", { input: {} });
      yield* other.operations.next();
      const foreign = yield* runtime.composition.catchError(
        () =>
          other.operations.next({
            target: question.target,
            grant: question.grant,
            outcome: { ok: true, value: { position: 4 } },
          }),
        function* (error) {
          return error;
        },
      );
      expect(foreign).toMatchObject({ code: "TARGET_OUTSIDE_TREE" });
      const wrongProgram = yield* runtime.composition.catchError(
        () =>
          driver.operations.next({
            target: { ...question.target, program: "forged" },
            grant: question.grant,
            outcome: { ok: true, value: { position: 4 } },
          }),
        function* (error) {
          return error;
        },
      );
      expect(wrongProgram).toMatchObject({ code: "PROGRAM_MISMATCH" });
      const next = yield* driver.operations.next({
        target: question.target,
        grant: question.grant,
        outcome: { ok: true, value: { position: 4 } },
      });
      if (next.done) {
        throw new Error("Expected next child question");
      }
      expect(next.interactions[0]!.request.input).toMatchObject({ seat: "O" });
      const duplicate = yield* driver.operations.next({
        target: question.target,
        grant: question.grant,
        outcome: { ok: true, value: { position: 4 } },
      });
      expect(duplicate).toEqual(next);
      const conflict = yield* runtime.composition.catchError(
        () =>
          driver.operations.next({
            target: question.target,
            grant: question.grant,
            outcome: { ok: true, value: { position: 0 } },
          }),
        function* (error) {
          return error;
        },
      );
      expect(conflict).toMatchObject({ code: "REPLY_CONFLICT" });
      expect(yield* driver.operations.next()).toEqual(next);
    }).result;
  });
  it(`${runtime.name}: one scoped response policy covers exact root and child ingress`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "iteration-ingress-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const host = createToolHost(runtime, {
      name: "ingress",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "store.sqlite"))),
    });
    await runtime.start(function* () {
      const direct = yield* host.drive(playTtt, "direct", { input: {} });
      const parent = yield* host.drive(gameParent, "parent", { input: {} });
      const receipts: boolean[] = [];
      yield* host.around({
        *respond(args, next) {
          const receipt = yield* next(...args);
          receipts.push(receipt.duplicate);
          return receipt;
        },
      });
      for (const [driver, tool, id] of [
        [direct, playTtt, "direct"],
        [parent, gameParent, "parent"],
      ] as const) {
        const step = yield* driver.operations.next();
        if (step.done) {
          throw new Error("Expected a waiting question");
        }
        const question = step.interactions[0]!;
        const response = { ...question, outcome: { ok: true as const, value: { position: 4 } } };
        const denied = new Error("policy denied response");
        yield* runtime.composition.scoped(function* () {
          yield* host.around({
            *respond() {
              throw denied;
            },
          });
          const failure = yield* runtime.composition.catchError(
            () => driver.operations.next(response),
            function* (error) {
              return error;
            },
          );
          expect(failure).toBe(denied);
          expect(yield* host.operations.interactions(tool, id)).toEqual([question]);
        });
        yield* driver.operations.next(response);
        yield* driver.operations.next(response);
      }
      expect(receipts).toEqual([false, true, false, true]);
    }).result;
  });
  it(`${runtime.name}: conflicting child tool IDs fail before persistence or session configuration`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "iteration-conflicts-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "store.sqlite");
    let configured = 0;
    const host = createToolHost(runtime, {
      name: "conflicts",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(dbPath)),
      *configure() {
        configured++;
      },
    });
    const first = defineTool("iteration/dup")
      .parameters(z.object({}))
      .execute(function* () {
        return "first";
      });
    const second = defineTool("iteration/dup")
      .parameters(z.object({}))
      .execute(function* () {
        return "second";
      });
    const conflicting = defineTool("iteration/conflicting")
      .parameters(z.object({}))
      .capabilities({ first, second })
      .execute(function* () {
        return "never";
      });
    await expect(
      runtime.start(function* () {
        const driver = yield* host.drive(conflicting, "c1", { input: {} });
        return yield* driver.operations.next();
      }).result,
    ).rejects.toThrow("Conflicting authored tool");
    await expect(
      runtime.start(() => host.operations.run(conflicting, "c1")).result,
    ).rejects.toThrow("Conflicting authored tool");
    expect(configured).toBe(0);
  });
  it(`${runtime.name}: direct iteration discovers and joins declared descendants`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "iteration-children-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const host = createToolHost(runtime, {
      name: "children",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "store.sqlite"))),
    });
    await runtime.start(function* () {
      const driver = yield* host.drive(root, "root", { input: { value: 4 } });
      expect(yield* driver.operations.next()).toEqual({
        done: true,
        state: "completed",
        value: 5,
      });
    }).result;
  });
});
