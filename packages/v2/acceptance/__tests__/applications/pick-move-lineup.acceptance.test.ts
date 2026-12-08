import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalHost } from "../../examples/pick-move/local.ts";
import { referee, sampledPlayer } from "../../examples/pick-move/game.ts";
import { createServer } from "node:http";
import { it, expect, onTestFinished } from "vitest";
import { createLatch, createSqliteDatabaseRig } from "@sweatpan.ts/testing";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createChatHttpServer } from "@sweatpan.ts/agent";
import { createChatRun } from "@sweatpan.ts/agent/internal";
import type { Operation } from "@standard-durability/core";
import { forEachRuntime } from "../runtime/assembly.ts";
import type { Player } from "../../examples/pick-move/contracts.ts";
import { openMatch } from "../../examples/pick-move/match.ts";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { createPiAiProvider } from "@sweatpan.ts/providers-pi-ai";
import { sampleJson } from "../../examples/pick-move/sampler.ts";
import type { Move, Turn, Seat } from "../../examples/pick-move/game.ts";

async function table<Y>(rt: Runtime<Y>) {
  const db = createSqliteDatabaseRig();
  onTestFinished(() => db.close());
  const calls: string[] = [];
  const script: { model: string; position: number; fail?: boolean; gate?: Promise<void> }[] = [];
  const entered = createLatch<void>();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    const { model, messages } = JSON.parse(body);
    calls.push(model);
    const reply = script.shift();
    if (!reply || model !== reply.model || !JSON.stringify(messages).includes("position")) {
      res.writeHead(400);
      res.end("unexpected request");
      return;
    }
    entered.resolve();
    await reply.gate;
    if (reply.fail) {
      res.writeHead(400);
      res.end("sampler unavailable");
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ id: "turn", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: JSON.stringify({ position: reply.position }) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    expect(script).toEqual([]);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected loopback port");
  }
  const presentations: { turn: Turn; respond: (m: Move) => Operation<void, Y> }[] = [];
  const registry = new Map<string, Player<Y>>();
  registry.set("picker/1", {
    kind: "human",
    present(turn, respond) {
      presentations.push({ turn, respond });
    },
  });
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  function resolveProvider<T>(runtime: Runtime<T>, id: string) {
    const model = {
      id,
      name: id,
      api: "openai-completions" as const,
      provider: "fixture",
      baseUrl,
      reasoning: false,
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 64,
    };
    return createPiAiProvider(runtime, {
      model,
      apiKey: "secret-not-a-reference",
      stream: (_, context, options) => streamSimple(model, context, options),
    });
  }
  for (const id of ["opus", "sol"]) {
    const provider = resolveProvider(rt, id);
    registry.set(id, { kind: "sampled", sample: (req) => sampleJson(provider, req) });
  }
  const run = <T>(op: () => Operation<T, Y>) => rt.start(op).result;
  const bind = (initial: Record<Seat, string>, id = "one") =>
    openMatch(rt, db.database, id, registry, initial);
  return { db, calls, entered, script, presentations, registry, run, bind, resolveProvider };
}
forEachRuntime(<Y>(rt: Runtime<Y>) => {
  for (const [X, O, moves, winner] of [
    ["opus", "sol", [0, 3, 1, 4, 2], "X"],
    ["picker/1", "sol", [0, 1, 2, 4, 3, 7], "O"],
    ["opus", "picker/1", [0, 1, 2, 3, 4, 5, 7, 6, 8], "X"],
    ["picker/1", "picker/1", [0, 1, 2, 4, 3, 5, 7, 6, 8], "draw"],
  ] as const) {
    it(`${rt.name}: ${X} vs ${O}: ${winner}`, async () => {
      const t = await table(rt);
      const m = t.bind({ X, O });
      const board: (Seat | null)[] = Array(9).fill(null);
      let result = await t.run(m.drive);
      for (const [i, position] of moves.entries()) {
        expect(result.state).toBe("waiting");
        const { turn, offer } = await t.run(m.current);
        const seat = i % 2 ? "O" : "X",
          player = seat === "X" ? X : O;
        expect(turn).toEqual({
          seat,
          board,
          legalPositions: board.flatMap((v, j) => (v === null ? [j] : [])),
        });
        if (player !== "picker/1") {
          t.script.push({ model: player, position });
        }
        await t.run(() => m.dispatch(offer));
        if (player === "picker/1") {
          await t.run(() => t.presentations.at(-1)!.respond({ position }));
        }
        await t.run(() => m.deliver(offer));
        result = await t.run(m.drive);
        board[position] = seat;
      }
      expect(result).toEqual({ state: "completed", value: { board, winner } });
      expect(t.calls.length + t.presentations.length).toBe(moves.length);
    });
  }
  it(`${rt.name}: a host-owned match samples O and parks for X after the answer reader disconnects`, async () => {
    const t = await table(rt);
    const seats = { X: "picker/1", O: "sol" };
    const match = t.bind(seats);
    await t.run(match.play);
    const { offer } = await t.run(match.current);
    const { respond } = t.presentations[0]!;
    const parked = createLatch<void>();
    const accepted = createLatch<void>();
    const resumeAfterDisconnect = createLatch<void>();
    const server = createChatHttpServer(rt, {
      createRun(thread, command) {
        return createChatRun(rt, {
          thread,
          command,
          *execute() {
            if (
              command?.type !== "answer" ||
              thread !== offer.match ||
              command.grant.resolutionId !== offer.grant.resolutionId ||
              command.grant.requestId !== offer.grant.requestId
            ) {
              throw new Error("Wrong answer");
            }
            yield* respond({ position: Number((command.value as Move).position) });
            yield* match.deliver(offer);
            accepted.resolve();
            yield* rt.fromPromise(() => resumeAfterDisconnect.promise);
            const state = yield* match.play();
            if (state.state !== "waiting") {
              throw new Error("Expected next question");
            }
            parked.resolve();
            return { thread, latest: null, turns: [] };
          },
        });
      },
    });
    try {
      const api = server.handlers;
      const disconnect = new AbortController();
      const response = await api.POST({
        params: { thread: offer.match },
        request: new Request("http://localhost/game", {
          method: "POST",
          signal: disconnect.signal,
          body: JSON.stringify({
            type: "answer",
            root: offer.match,
            execution: offer.match,
            grant: offer.grant,
            value: { position: 4 },
          }),
        }),
      });
      expect(response.status).toBe(200);
      await accepted.promise; // No caller has pulled the response body.
      disconnect.abort();
      await expect(response.arrayBuffer()).rejects.toThrow();
      expect(t.calls).toEqual([]);
      t.script.push({ model: "sol", position: 0 });
      resumeAfterDisconnect.resolve();
      await parked.promise;
      expect(t.calls).toEqual(["sol"]);
      // A read-only reconnect cannot cause O to play.
      const next = await t.run(t.bind(seats).current);
      expect(next.offer).not.toEqual(offer);
      expect(next.turn).toMatchObject({
        seat: "X",
        board: ["O", null, null, null, "X", null, null, null, null],
      });
    } finally {
      resumeAfterDisconnect.resolve();
      await server.close();
    }
  });
  it(`${rt.name}: CLI exit after acceptance leaves the sampled reply for the next owner`, async () => {
    const t = await table(rt);
    const seats = { X: "picker/1", O: "sol" };
    const match = t.bind(seats);
    await t.run(match.play);
    const { offer } = await t.run(match.current);
    const accepted = createLatch<void>();
    const released = createLatch<void>();
    const owner = rt.start(function* () {
      yield* t.presentations[0]!.respond({ position: 4 });
      yield* match.deliver(offer);
      accepted.resolve();
      yield* rt.fromPromise(() => released.promise);
      return yield* match.play();
    });
    try {
      await Promise.race([accepted.promise, owner.result]);
      await owner.cancel();
    } finally {
      released.resolve();
      await owner.cancel();
    }
    expect(t.calls).toEqual([]);
    t.db.reopen();
    const reopened = t.bind(seats);
    t.script.push({ model: "sol", position: 0 });
    expect(await t.run(reopened.play)).toMatchObject({ state: "waiting" });
    expect((await t.run(reopened.current)).turn).toMatchObject({
      seat: "X",
      board: ["O", null, null, null, "X", null, null, null, null],
    });
    expect(t.calls).toEqual(["sol"]);
  });
  it(`${rt.name}: two games can ask the same Sol binding concurrently`, async () => {
    const t = await table(rt);
    const seats = { X: "sol", O: "picker/1" };
    const a = t.bind(seats, "game-a");
    const b = t.bind(seats, "game-b");
    const releaseA = createLatch<void>();
    t.script.push({ model: "sol", position: 4, gate: releaseA.promise });
    const playingA = t.run(a.play);
    try {
      await Promise.race([
        t.entered.promise,
        playingA.then(() => {
          throw new Error("Expected A's sample to be pending");
        }),
      ]);
      const first = await t.run(a.current);
      t.script.push({ model: "sol", position: 0 });
      await t.run(b.play);
      expect(await t.run(a.current)).toEqual(first);
      expect((await t.run(b.current)).turn).toMatchObject({
        seat: "O",
        board: ["X", null, null, null, null, null, null, null, null],
      });
    } finally {
      releaseA.resolve();
      await playingA;
    }
    expect((await t.run(a.current)).turn).toMatchObject({
      seat: "O",
      board: [null, null, null, null, "X", null, null, null, null],
    });
    expect(t.calls).toEqual(["sol", "sol"]);
  });
  it(`${rt.name}: authored app seats a human and a sampled player and reopens by name`, async () => {
    const t = await table(rt);
    const dir = mkdtempSync(join(tmpdir(), "lineup-local-"));
    const players = createLocalHost({
      database: join(dir, "players.sqlite"),
      resolveProvider: t.resolveProvider,
    });
    const O = players.host(sampledPlayer, { id: "player-sol", model: "sol" });
    const opus = players.host(sampledPlayer, { id: "player-opus", model: "opus" });
    function open() {
      const app = createLocalHost({ database: join(dir, "match.sqlite") });
      return {
        app,
        game: app.program(referee).onElicit("pickMove", { X: null, O }, (turn) => turn.seat),
      };
    }
    let local = open();
    try {
      const turn: Turn = {
        seat: "X",
        board: Array(9).fill(null),
        legalPositions: [0, 1, 2, 3, 4, 5, 6, 7, 8],
      };
      t.script.push({ model: "sol", position: 4 }, { model: "opus", position: 2 });
      expect(await O.invoke("warmup", turn)).toEqual({ position: 4 });
      expect(await opus.invoke("warmup", turn)).toEqual({ position: 2 });
      expect(await O.invoke("warmup", turn)).toEqual({ position: 4 });
      const retuned = players.host(sampledPlayer, { id: "player-sol", model: "opus" });
      await expect(retuned.invoke("warmup", turn)).rejects.toThrow();
      const first = await local.game.run("friday", {});
      if (first.state !== "question") {
        throw new Error("Expected human turn");
      }
      await first.respond({ position: 4 });
      local.app.close();
      local = open();
      t.script.push({ model: "sol", position: 0 });
      const next = await local.game.run("friday", {});
      expect(next).toMatchObject({
        state: "question",
        input: { seat: "X", board: ["O", null, null, null, "X", null, null, null, null] },
      });
      expect(t.calls).toEqual(["sol", "opus", "sol"]);
      const changed = local.app
        .program(referee)
        .onElicit("pickMove", { X: opus, O: opus }, (turn) => turn.seat);
      await expect(changed.run("friday", {})).rejects.toThrow(/Original responder unavailable/);
      if (next.state !== "question") {
        throw new Error("Expected original pending turn");
      }
      await next.respond({ position: 1 });
      local.app.close();
      local = open();
      const rebound = local.app
        .program(referee)
        .onElicit("pickMove", { X: null, O: null }, (turn) => turn.seat);
      const fresh = await rebound.run("friday", {});
      expect(fresh).toMatchObject({
        state: "question",
        input: { seat: "O", board: ["O", "X", null, null, "X", null, null, null, null] },
      });
      expect(t.calls).toEqual(["sol", "opus", "sol"]);
    } finally {
      local.app.close();
      players.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it(`${rt.name}: one host command plays a headless match`, async () => {
    const t = await table(rt);
    const match = t.bind({ X: "opus", O: "sol" });
    for (const [index, position] of [0, 3, 1, 4, 2].entries()) {
      t.script.push({ model: index % 2 ? "sol" : "opus", position });
    }
    expect(await t.run(match.play)).toMatchObject({ state: "completed", value: { winner: "X" } });
    expect(t.calls).toEqual(["opus", "sol", "opus", "sol", "opus"]);
    expect(t.presentations).toEqual([]);
  });
  for (const X of ["picker/1", "opus"]) {
    it(`${rt.name}: committed ${X} choice survives both reconnect cuts`, async () => {
      const t = await table(rt);
      let m = t.bind({ X, O: "picker/1" });
      await t.run(m.drive);
      const { offer } = await t.run(m.current);
      if (X === "opus") {
        t.script.push({ model: X, position: 4 });
      }
      await t.run(() => m.dispatch(offer));
      if (X === "picker/1") {
        await t.run(() => t.presentations[0]!.respond({ position: 4 }));
      }
      expect(await t.run(() => m.choice(offer))).toMatchObject({
        status: "completed",
        value: { position: 4 },
      });
      expect((await t.run(m.current)).offer).toEqual(offer);
      t.db.reopen();
      m = t.bind({ X, O: "picker/1" });
      expect((await t.run(m.current)).offer).toEqual(offer);
      await t.run(() => m.dispatch(offer));
      await t.run(() => m.deliver(offer));
      t.db.reopen();
      m = t.bind({ X, O: "picker/1" });
      for (let i = 0; i < 2; i++) {
        expect(await t.run(m.read)).not.toMatchObject({ interaction: { state: "waiting" } });
      }
      expect(t.calls.length + t.presentations.length).toBe(1);
      await t.run(m.drive);
      expect((await t.run(m.current)).turn).toMatchObject({
        seat: "O",
        board: [null, null, null, null, "X", null, null, null, null],
      });
      await expect(t.run(() => m.deliver(offer))).rejects.toThrow();
    });
  }
  for (const O of ["picker/1", "sol"]) {
    it(`${rt.name}: malformed, occupied and stale ${O} moves`, async () => {
      const t = await table(rt);
      const m = t.bind({ X: "picker/1", O });
      await t.run(m.drive);
      const x = (await t.run(m.current)).offer;
      await t.run(() => m.dispatch(x));
      const respond = t.presentations[0]!.respond;
      for (const bad of [{}, { position: "4" }, { position: 1.5 }, { position: 9 }]) {
        await expect(t.run(() => respond(bad as Move))).rejects.toThrow();
        expect((await t.run(m.current)).offer).toEqual(x);
      }
      await t.run(() => respond({ position: 4 }));
      await t.run(() => m.deliver(x));
      await t.run(m.drive);
      const o = await t.run(m.current);
      await expect(t.run(() => respond({ position: 1 }))).rejects.toThrow();
      if (O === "sol") {
        t.script.push({ model: O, position: 4 });
      }
      await t.run(() => m.dispatch(o.offer));
      if (O === "picker/1") {
        await t.run(() => t.presentations.at(-1)!.respond({ position: 4 }));
      }
      await t.run(() => m.deliver(o.offer));
      await t.run(m.drive);
      const retry = await t.run(m.current);
      expect(retry.turn).toEqual(o.turn);
      expect(retry.offer).not.toEqual(o.offer);
      await expect(t.run(() => m.deliver(o.offer))).rejects.toThrow();
      const other = t.bind({ X: "picker/1", O }, "two");
      await t.run(other.drive);
      await expect(t.run(() => other.dispatch(retry.offer))).rejects.toThrow();
      expect((await t.run(m.current)).offer).toEqual(retry.offer);
      if (O === "sol") {
        t.script.push({ model: O, position: 0 });
      }
      await t.run(() => m.dispatch(retry.offer));
      if (O === "picker/1") {
        await t.run(() => t.presentations.at(-1)!.respond({ position: 0 }));
      }
      await t.run(() => m.deliver(retry.offer));
      await t.run(m.drive);
      expect((await t.run(m.current)).turn.seat).toBe("X");
    });
  }
  it(`${rt.name}: reject invalid wiring; a registered but undispatched turn can change players`, async () => {
    const t = await table(rt);
    for (const l of [
      { X: "opus" },
      { O: "sol" },
      { X: "opus", O: "missing" },
      { X: "opus", O: "sol", Z: "sol" },
    ]) {
      expect(() => t.bind(l as Record<Seat, string>)).toThrow();
    }
    const m = t.bind({ X: "opus", O: "sol" });
    await t.run(m.drive);
    const original = await t.run(m.current);
    t.db.reopen();
    // Registration alone did not dispatch X. A new binding may answer this offer.
    const changed = t.bind({ X: "picker/1", O: "sol" });
    expect(await t.run(changed.current)).toEqual(original);
    await t.run(() => changed.dispatch(original.offer));
    expect(t.presentations).toHaveLength(1);
    expect(t.calls).toEqual([]);
  });
  it(`${rt.name}: unresolved sampling stays occupied across a new host`, async () => {
    const t = await table(rt);
    const m = t.bind({ X: "opus", O: "sol" });
    await t.run(m.drive);
    const { offer } = await t.run(m.current);
    const release = createLatch<void>();
    t.script.push({ model: "opus", position: 4, gate: release.promise });
    const running = t.run(() => m.dispatch(offer));
    try {
      await Promise.race([
        t.entered.promise,
        running.then(() => {
          throw new Error("Expected pending HTTP");
        }),
      ]);
      await expect(t.run(() => m.dispatch(offer))).rejects.toThrow(/occupied/);
      const fresh = t.bind({ X: "sol", O: "opus" });
      expect(await t.run(() => fresh.dispatch(offer))).toMatchObject({ state: "occupied" });
      expect(await t.run(() => fresh.choice(offer))).toMatchObject({ status: "running" });
      expect((await t.run(fresh.current)).offer).toEqual(offer);
    } finally {
      release.resolve();
      await running;
    }
    expect(t.calls).toEqual(["opus"]);
  });
  it(`${rt.name}: sampler failure does not place a mark`, async () => {
    const t = await table(rt);
    const m = t.bind({ X: "opus", O: "sol" });
    await t.run(m.drive);
    const pending = await t.run(m.current);
    t.script.push({ model: "opus", position: 4, fail: true });
    await expect(t.run(() => m.dispatch(pending.offer))).rejects.toThrow();
    expect(await t.run(m.current)).toEqual(pending);
    await expect(t.run(() => m.deliver(pending.offer))).rejects.toThrow();
  });
});
