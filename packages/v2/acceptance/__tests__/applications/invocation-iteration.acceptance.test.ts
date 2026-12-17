import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createToolHost } from "@sweatpan.ts/tools";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  it(`${runtime.name}: a lazy invocation resumes an exact accepted move in a new scope`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "invocation-iteration-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const connections: DatabaseSync[] = [];
    const host = createToolHost(runtime, {
      name: "iteration-games",
      storage: sqliteToolStorage(runtime, () => {
        const db = new DatabaseSync(join(dir, "games.sqlite"));
        connections.push(db);
        return db;
      }),
    });
    const driverOp = host.drive(playTtt, "game", { input: {} });
    expect(connections).toHaveLength(0);
    const response = await runtime.start(function* () {
      const driver = yield* driverOp;
      expect(connections).toHaveLength(0);
      const first = yield* driver.operations.next();
      if (first.done || first.stop !== undefined) {
        throw new Error("Expected a root interaction for X");
      }
      const question = first.interactions[0]!;
      expect(question.request.input).toEqual({
        board: Array.from({ length: 9 }, () => null),
        seat: "X",
      });
      const repeated = yield* driver.operations.next();
      expect(repeated).toEqual(first);
      // Acceptance is independently durable; disposing this owner does not advance it.
      const outcome = { ok: true as const, value: { position: 4 } };
      const reply = { target: question.target, grant: question.grant, outcome };
      yield* host.operations.respond(playTtt, "game", reply);
      return reply;
    }).result;
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
    await runtime.start(function* () {
      const driver = yield* host.drive(playTtt, "game");
      // A lost acknowledgement cannot turn a duplicate into a fresh drive.
      const accepted = yield* driver.operations.next(response);
      expect(accepted).toMatchObject({
        state: "stopped",
        stop: { state: "yielded", reason: "accepted-pending" },
      });
      expect((yield* host.operations.read(playTtt, "game"))?.frontier.position).toBe(2);
      const step = yield* driver.operations.next();
      if (step.done || step.stop !== undefined) {
        throw new Error("Expected a root interaction for O");
      }
      expect(step.interactions[0]!.request.input).toEqual({
        board: [null, null, null, null, "X", null, null, null, null],
        seat: "O",
      });
      // An exact duplicate cannot answer the successor question.
      expect(yield* driver.operations.next(response)).toEqual(step);
    }).result;
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
  });
});
