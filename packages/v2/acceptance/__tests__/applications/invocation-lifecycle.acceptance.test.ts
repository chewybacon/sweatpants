import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { expect, it, onTestFinished } from "vitest";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createToolHost, defineTool, installAdmissionMode } from "@sweatpan.ts/tools";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  function rig() {
    const dir = mkdtempSync(join(tmpdir(), "invocation-lifecycle-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return createToolHost(runtime, {
      name: "lifecycle",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "store.sqlite"))),
    });
  }

  it(`${runtime.name}: completed iteration is cached and escaped drivers reject`, async () => {
    const host = rig();
    let executions = 0;
    const tool = defineTool("lifecycle/terminal")
      .parameters(z.object({}))
      .execute(function* () {
        executions++;
        return "finished";
      });
    const driver = await runtime.start(function* () {
      const driver = yield* host.drive(tool, "one", {});
      const expected = { done: true, state: "completed", value: "finished" };
      expect(yield* driver.operations.next()).toEqual(expected);
      expect(yield* driver.operations.next()).toEqual(expected);
      expect(executions).toBe(1);
      const failure = yield* runtime.composition.catchError(
        () =>
          driver.operations.next({
            target: { execution: "one", program: tool.id },
            grant: { requestId: "fake", resolutionId: "fake" },
            outcome: { ok: true, value: {} },
          }),
        function* (error) {
          return error;
        },
      );
      expect(failure).toBeInstanceOf(Error);
      expect(yield* driver.operations.next()).toEqual(expected);
      return driver;
    }).result;
    await expect(runtime.start(() => driver.operations.next()).result).rejects.toMatchObject({
      code: "DRIVER_CLOSED",
      target: { execution: "one", program: tool.id },
      message: expect.stringContaining(`(${tool.id} @ one)`),
    });
    expect(executions).toBe(1);
    await runtime.start(function* () {
      const reopened = yield* host.drive(tool, "one");
      expect(yield* reopened.operations.next()).toEqual({
        done: true,
        state: "completed",
        value: "finished",
      });
    }).result;
    expect(executions).toBe(1);
  });

  it(`${runtime.name}: overlapping advancement rejects before accepting a response and releases its guard`, async () => {
    const host = rig();
    const admissionCommitted = barrier();
    const releaseAdmission = barrier();
    await runtime.start(function* () {
      yield* host.around({
        *resolve(args, next) {
          yield* next(...args);
          admissionCommitted.resolve();
          yield* runtime.fromPromise(() => releaseAdmission.promise);
        },
      });
      const driver = yield* host.drive(playTtt, "overlap", {});
      const results = yield* runtime.all([
        () => driver.operations.next(),
        function* () {
          yield* runtime.fromPromise(() => admissionCommitted.promise);
          try {
            const rejected = yield* runtime.composition.catchError(
              () =>
                driver.operations.next({
                  target: { execution: "overlap", program: playTtt.id },
                  grant: { requestId: "fake", resolutionId: "fake" },
                  outcome: { ok: true, value: { position: 4 } },
                }),
              function* (error) {
                return error;
              },
            );
            expect(rejected).toMatchObject({ code: "CONCURRENT_STEP" });
          } finally {
            releaseAdmission.resolve();
          }
          return undefined;
        },
      ]);
      const first = results[0];
      expect(first).toMatchObject({ done: false, interactions: [expect.anything()] });
      expect(yield* driver.operations.next()).toEqual(first);
    }).result;
  });

  it(`${runtime.name}: failed resolution retries and create-only applies once per driver`, async () => {
    const host = rig();
    await runtime.start(function* () {
      const driver = yield* host.drive(playTtt, "retry", {});
      const denied = new Error("denied");
      yield* runtime.composition.scoped(function* () {
        yield* host.around({
          *resolve() {
            throw denied;
          },
        });
        const failure = yield* runtime.composition.catchError(
          () => driver.operations.next(),
          function* (error) {
            return error;
          },
        );
        expect(failure).toBe(denied);
      });
      yield* installAdmissionMode(host, "create-only");
      const first = yield* driver.operations.next();
      expect(first).toMatchObject({ done: false, interactions: [expect.anything()] });
      expect(yield* driver.operations.next()).toEqual(first);
    }).result;
  });
});
