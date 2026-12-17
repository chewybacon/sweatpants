import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, onTestFinished } from "vitest";
import type { Operation, Outcome } from "@standard-durability/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createToolHost, type InvocationStep } from "@sweatpan.ts/tools";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { pickMove, playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

const empty = Array.from({ length: 9 }, () => null);
const centre = [null, null, null, null, "X", null, null, null, null];

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  it(`${runtime.name}: direct games answer exact targets and resume after reopen without a model or thread`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "direct-game-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const connections: DatabaseSync[] = [];
    // The whole composition site: storage plus effects (playTtt needs none).
    const configure = () =>
      createToolHost(runtime, {
        name: "games",
        storage: sqliteToolStorage(runtime, () => {
          const db = new DatabaseSync(join(dir, "games.sqlite"));
          connections.push(db);
          return db;
        }),
      }).operations;
    const command = <T>(work: () => Operation<T, Y>) => runtime.start(work).result;
    const move = (position: number): Outcome<unknown, unknown> => ({
      ok: true,
      value: { position },
    });
    let games = configure();

    const waiting = async (work: () => Operation<InvocationStep<unknown>, Y>) => {
      const step = await command(work);
      if (step.state !== "waiting" || step.interactions.length !== 1) {
        throw new Error(`Expected one root wait, got ${step.state}`);
      }
      return step.interactions[0];
    };
    const a = await waiting(() => games.invoke(playTtt, "a", {}));
    const b = await waiting(() => games.invoke(playTtt, "b", {}));
    expect(a).toEqual({
      target: { execution: "a", program: playTtt.id },
      key: "pickMove",
      blocking: true,
      context: { board: empty, seat: "X" },
      grant: a.grant,
      request: { effect: pickMove.id, input: { board: empty, seat: "X" } },
    });

    // Neither another game's grant nor a presentation key/read position is answer authority.
    await expect(
      command(() => games.respond(playTtt, "b", { grant: a.grant, outcome: move(4) })),
    ).rejects.toMatchObject({ code: "GRANT_UNKNOWN" });
    const forged = { requestId: a.grant.requestId, resolutionId: JSON.stringify(["a", 0]) };
    await expect(
      command(() => games.respond(playTtt, "a", { grant: forged, outcome: move(4) })),
    ).rejects.toMatchObject({ code: "GRANT_UNKNOWN" });
    const untouched = await command(() => games.read(playTtt, "a"));
    expect(untouched?.interactionHistory).toMatchObject([{ state: "waiting" }]);
    expect(await command(() => games.interactions(playTtt, "a"))).toEqual([a]);

    // The command owner stops after acceptance and before the Guest sees the move.
    const accepted = await command(() =>
      games.respond(playTtt, "a", { grant: a.grant, outcome: move(4) }),
    );
    expect(accepted.duplicate).toBe(false);
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow(); // every command joined its cleanup
    }

    // Reopen storage: a fresh caller inspects through the host, not the journal.
    games = configure();
    const parked = await command(() => games.read(playTtt, "a"));
    expect(parked?.status).toBe("running");
    expect(await command(() => games.interactions(playTtt, "a"))).toEqual([]);
    expect(parked?.interactionHistory).toEqual([
      {
        sequence: 1,
        effect: pickMove.id,
        input: { board: empty, seat: "X" },
        state: "replied",
        outcome: { ok: true, value: { position: 4 } },
      },
    ]);
    const resumed = await waiting(() => games.run(playTtt, "a"));
    expect(resumed.request.input).toEqual({ board: centre, seat: "O" });

    // Retrying the accepted command is a duplicate, never a move on the successor board.
    const retried = await command(() =>
      games.respond(playTtt, "a", { grant: a.grant, outcome: move(4) }),
    );
    expect(retried).toMatchObject({ duplicate: true, receipt: accepted.receipt });
    await expect(
      command(() => games.respond(playTtt, "a", { grant: a.grant, outcome: move(0) })),
    ).rejects.toMatchObject({ code: "REPLY_CONFLICT" });
    const successor = await command(() => games.read(playTtt, "a"));
    expect(await command(() => games.interactions(playTtt, "a"))).toEqual([resumed]);
    expect(successor?.interactionHistory.map((item) => item.state)).toEqual(["replied", "waiting"]);
    expect(successor?.interactionHistory[1]).toMatchObject({ input: { board: centre, seat: "O" } });

    // B never moved.
    const other = await command(() => games.read(playTtt, "b"));
    expect(await command(() => games.interactions(playTtt, "b"))).toEqual([b]);
    expect(other?.interactionHistory).toEqual([
      { sequence: 1, effect: pickMove.id, input: { board: empty, seat: "X" }, state: "waiting" },
    ]);

    // Uninterrupted advancement reaches the same board.
    const direct = await command(function* () {
      const started = yield* games.invoke(playTtt, "c", {});
      if (started.state !== "waiting") {
        throw new Error("Expected X to move");
      }
      const [wait] = started.interactions;
      yield* games.respond(playTtt, "c", { grant: wait.grant, outcome: move(4) });
      return yield* games.run(playTtt, "c");
    });
    expect(direct).toMatchObject({
      state: "waiting",
      interactions: [{ key: "pickMove", request: resumed.request }],
    });
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
  });
});
