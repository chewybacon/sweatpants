import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createServer } from "node:http";
import { z } from "zod";
import { createToolHost, defineTool } from "@sweatpan.ts/tools";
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
  it(`${runtime.name}: an interrupted real HTTP effect remains occupied without redelivery`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "invocation-occupied-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const received = barrier();
    const disconnected = barrier();
    let deliveries = 0;
    const server = createServer((_request, response) => {
      deliveries++;
      response.on("close", disconnected.resolve);
      received.resolve();
      // Hold the real response until the owner's fetch is aborted.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    const tool = defineTool("interruption/http")
      .parameters(z.object({}))
      .execute(function* (_, ctx) {
        return yield* ctx.await(
          async (signal) => {
            const response = await fetch(`http://127.0.0.1:${address.port}/effect`, { signal });
            return await response.text();
          },
          { record: { key: "request" } },
        );
      });
    const host = createToolHost(runtime, {
      name: "occupied",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "store.sqlite"))),
    });
    const owner = runtime.start(function* () {
      const driver = yield* host.drive(tool, "effect", { input: {} });
      return yield* driver.operations.next();
    });
    const ownerResult = owner.result.then(
      () => "returned",
      () => "interrupted",
    );
    const observe = () =>
      runtime.start(function* () {
        yield* host.around({
          *interactions() {
            throw new Error("unexpected scan on root occupied stop");
          },
        });
        const driver = yield* host.drive(tool, "effect");
        return yield* driver.operations.next();
      }).result;
    try {
      await received.promise;
      const occupied = await observe();
      expect(occupied).toMatchObject({
        done: false,
        state: "stopped",
        stop: { state: "occupied" },
        interactions: [],
      });
      await owner.cancel();
      await disconnected.promise;
      expect(await ownerResult).toBe("interrupted");
      expect(await observe()).toEqual(occupied);
      expect(deliveries).toBe(1);
    } finally {
      await owner.cancel();
      await ownerResult;
    }
  });
  it(`${runtime.name}: interruption after answer commit preserves acceptance and exact retry`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "invocation-interruption-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const connections: DatabaseSync[] = [];
    const host = createToolHost(runtime, {
      name: "interruption",
      storage: sqliteToolStorage(runtime, () => {
        const db = new DatabaseSync(join(dir, "store.sqlite"));
        connections.push(db);
        return db;
      }),
    });
    const question = await runtime.start(function* () {
      const driver = yield* host.drive(playTtt, "game", { input: {} });
      const first = yield* driver.operations.next();
      if (first.done) {
        throw new Error("Expected initial question");
      }
      return first.interactions[0]!;
    }).result;
    const response = {
      target: question.target,
      grant: question.grant,
      outcome: { ok: true as const, value: { position: 4 } },
    };
    const answerAccepted = barrier();
    const allowReturn = barrier();
    const owner = runtime.start(function* () {
      yield* host.around({
        *respond(args, next) {
          const accepted = yield* next(...args);
          answerAccepted.resolve();
          yield* runtime.fromPromise(() => allowReturn.promise);
          return accepted;
        },
      });
      const driver = yield* host.drive(playTtt, "game");
      return yield* driver.operations.next(response);
    });
    const outcome = owner.result.then(
      () => "returned",
      () => "interrupted",
    );
    try {
      await answerAccepted.promise;
      await owner.cancel();
      expect(await outcome).toBe("interrupted");
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      const snapshot = await runtime.start(() => host.operations.read(playTtt, "game")).result;
      expect(snapshot?.status).toBe("running");
      expect(snapshot?.cancellation).toBeUndefined();
      expect(snapshot?.interactionHistory).toHaveLength(1);
      expect(snapshot?.interactionHistory[0]).toMatchObject({ state: "replied" });
      await runtime.start(function* () {
        const driver = yield* host.drive(playTtt, "game");
        const pending = yield* driver.operations.next(response);
        expect(pending).toMatchObject({
          state: "stopped",
          stop: { state: "yielded", reason: "accepted-pending" },
        });
        const resumed = yield* driver.operations.next();
        if (resumed.done) {
          throw new Error("Expected successor question");
        }
        expect(resumed.interactions[0]!.request.input).toMatchObject({
          seat: "O",
          board: [null, null, null, null, "X", null, null, null, null],
        });
        expect(yield* driver.operations.next(response)).toEqual(resumed);
      }).result;
    } finally {
      allowReturn.resolve();
      await owner.cancel();
      await outcome;
    }
  });
});
