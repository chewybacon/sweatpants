import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { expect, it, onTestFinished } from "vitest";
import type { Runtime } from "@sweatpan.ts/runtime";
import { installAdmissionMode, createToolHost, defineTool } from "@sweatpan.ts/tools";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { forEachRuntime } from "../runtime/assembly.ts";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  for (const winner of ["left", "right"] as const) {
    it(`${runtime.name}: ${winner} wins create-only publication after concurrent async validation`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "invocation-race-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const entered = { left: barrier(), right: barrier() };
      const release = { left: barrier(), right: barrier() };
      let validate = true;
      const tool = defineTool("admission/race")
        .parameters(
          z.enum(["left", "right"]).transform(async (value) => {
            if (!validate) {
              throw new Error("Recovery reran validation");
            }
            entered[value].resolve();
            await release[value].promise;
            return "normalized";
          }),
        )
        .execute(function* (value) {
          return value;
        });
      const host = createToolHost(runtime, {
        name: "race",
        storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "store.sqlite"))),
      });
      const start = (value: "left" | "right") =>
        runtime.start(function* () {
          yield* installAdmissionMode(host, "create-only");
          const driver = yield* host.drive(tool, "one", value);
          return yield* driver.operations.next();
        });
      const left = start("left");
      const right = start("right");
      // Observe both results immediately so intentional rejection never goes unhandled.
      const leftResult = left.result.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const rightResult = right.result.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        await Promise.all([entered.left.promise, entered.right.promise]);
        release[winner].resolve();
        expect(await (winner === "left" ? leftResult : rightResult)).toEqual({
          value: { done: true, state: "completed", value: "normalized" },
        });
        release[winner === "left" ? "right" : "left"].resolve();
        expect(await (winner === "left" ? rightResult : leftResult)).toMatchObject({
          error: { code: "EXISTS" },
        });
        validate = false;
        const resumed = await runtime.start(function* () {
          const driver = yield* host.drive(tool, "one");
          return yield* driver.operations.next();
        }).result;
        expect(resumed).toEqual({
          done: true,
          state: "completed",
          value: "normalized",
        });
      } finally {
        release.left.resolve();
        release.right.resolve();
        await Promise.all([left.cancel(), right.cancel()]);
        await Promise.all([leftResult, rightResult]);
      }
    });
  }
});
