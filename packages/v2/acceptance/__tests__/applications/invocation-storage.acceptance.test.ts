import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createMemoryJournalStore } from "@sweatpan.ts/storage-memory";
import { createSqliteJournalStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  it(`${runtime.name}: storage resolution atomically admits immutable input without creating rejected invocations`, async () => {
    await runtime.start(function* () {
      const db = new DatabaseSync(":memory:");
      yield* runtime.composition.ensure(function* () {
        db.close();
      });
      const store = createSqliteJournalStore<unknown, unknown, unknown, unknown, unknown, Y>({
        connection: createNodeSqliteConnection(db),
        id: "game",
        program: "game/v1",
        equals: isDeepStrictEqual,
        serialization: {
          *resolve() {
            return v8Serializer;
          },
        },
      });
      expect(yield* store.resolve({ mode: "resume-only", input: { supplied: false } })).toEqual({
        ok: false,
        code: "MISSING",
      });
      expect(
        yield* store.resolve({ mode: "create-or-resume", input: { supplied: false } }),
      ).toEqual({ ok: false, code: "INPUT_REQUIRED" });
      expect(db.prepare("SELECT count(*) AS n FROM sweatpants_executions").get()).toMatchObject({
        n: 0,
      });
      expect(yield* store.activations.read()).toBeUndefined();
      expect(
        yield* store.resolve({ mode: "create-only", input: { supplied: true, value: undefined } }),
      ).toEqual({ ok: true });
      const activation = yield* store.activations.read();
      expect(activation?.execution).toBe("game");
      expect((yield* store.open().read()).revision).toBe(1);
      expect(
        yield* store.resolve({ mode: "create-only", input: { supplied: true, value: undefined } }),
      ).toEqual({ ok: false, code: "EXISTS" });
      expect(yield* store.resolve({ mode: "resume-only", input: { supplied: false } })).toEqual({
        ok: true,
      });
      expect(
        yield* store.resolve({ mode: "create-or-resume", input: { supplied: true, value: 1 } }),
      ).toEqual({ ok: false, code: "INPUT_CONFLICT" });
      expect(yield* store.activations.read()).toEqual(activation);
      expect(yield* store.open().read()).toMatchObject({
        revision: 1,
        admission: { input: undefined },
      });
    }).result;
  });

  it(`${runtime.name}: memory store shares durable resolveRoot semantics without synthesizing absent rows`, async () => {
    await runtime.start(function* () {
      const store = createMemoryJournalStore<unknown, unknown, unknown, unknown>({
        program: "game/v1",
        equals: isDeepStrictEqual,
      });
      expect(yield* store.resolve({ mode: "resume-only", input: { supplied: false } })).toEqual({
        ok: false,
        code: "MISSING",
      });
      expect(yield* store.activations.read()).toBeUndefined();
      expect(
        yield* store.resolve({ mode: "create-only", input: { supplied: true, value: { x: 1 } } }),
      ).toEqual({ ok: true });
      expect((yield* store.activations.read())?.execution).toBe(store.id);
      expect(
        yield* store.resolve({ mode: "create-only", input: { supplied: true, value: { x: 1 } } }),
      ).toEqual({ ok: false, code: "EXISTS" });
      expect(
        yield* store.resolve({
          mode: "create-or-resume",
          input: { supplied: true, value: { x: 2 } },
        }),
      ).toEqual({ ok: false, code: "INPUT_CONFLICT" });
      expect(yield* store.open().read()).toMatchObject({
        revision: 1,
        admission: { input: { x: 1 } },
      });
    }).result;
  });
});
