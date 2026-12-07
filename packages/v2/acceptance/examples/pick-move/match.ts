import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as matches } from "node:util";
import { z } from "zod";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import type { Runtime } from "@sweatpan.ts/runtime";
import { createToolSession } from "@sweatpan.ts/tools/internal";
import { createSqliteJournalStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import {
  referee,
  humanPlayer,
  sampledPlayer,
  pickMove,
  turnSchema,
  type Seat,
  type Move,
  type Result,
} from "./game.ts";

import type { Offer, Player } from "./contracts.ts";

const refs = z.object({ X: z.string().min(1), O: z.string().min(1) }).strict();

/** One command owner per open match. Reading and delivering never drive the referee. */
export function openMatch<Y>(
  runtime: Runtime<Y>,
  db: DatabaseSync,
  id: string,
  registry: ReadonlyMap<string, Player<Y>>,
  seats: Record<Seat, string>,
) {
  const lineup = refs.parse(seats);
  for (const ref of Object.values(lineup)) {
    if (!registry.has(ref)) {
      throw new Error("Unavailable player configuration");
    }
  }
  function journal<R>(key: string, program: string) {
    return createSqliteJournalStore<R, CapabilityRequest, unknown, string, unknown, Y>({
      id: key,
      program,
      connection: createNodeSqliteConnection(db),
      equals: matches,
      serialization: {
        *resolve() {
          return v8Serializer;
        },
      },
    }).open();
  }
  const game = createToolSession(runtime, referee, {
    journal: journal<Result>(JSON.stringify(["match", id]), referee.id),
    matches,
  });
  function* current() {
    const s = yield* game.journal.read();
    if (
      s.status !== "running" ||
      s.interaction?.state !== "waiting" ||
      s.pending?.request.effect !== pickMove.id
    ) {
      throw new Error("No pending turn");
    }
    return {
      offer: { match: id, grant: s.interaction.grant },
      turn: turnSchema.parse(s.pending.request.input),
    };
  }
  function* pending(target: Offer) {
    const p = yield* current();
    if (!matches(target, p.offer)) {
      throw new Error("Stale or foreign offer");
    }
    return p.turn;
  }
  function playerJournal(target: Offer, program: string) {
    return journal<Move>(JSON.stringify(["move", id, target.grant.resolutionId]), program);
  }
  const assignment = z.object({ key: z.string(), kind: z.enum(["human", "sampled"]) });
  function dispatchRecord(target: Offer) {
    return journal<never>(
      JSON.stringify(["dispatch", id, target.grant.resolutionId]),
      "lineup/dispatch/1",
    );
  }
  function* choice(target: Offer) {
    yield* pending(target);
    const route = yield* dispatchRecord(target).read();
    const { kind } = assignment.parse(route.admission?.input);
    return yield* playerJournal(
      target,
      kind === "sampled" ? sampledPlayer.id : humanPlayer.id,
    ).read();
  }
  let dispatching = false;
  const match = {
    read: () => game.journal.read(),
    current,
    *drive() {
      return (yield* game.journal.read()).admission ? yield* game.run() : yield* game.start({});
    },
    *dispatch(target: Offer) {
      if (dispatching) {
        throw new Error("Dispatch occupied");
      }
      dispatching = true;
      try {
        const turn = yield* pending(target);
        const address = dispatchRecord(target);
        const stored = (yield* address.read()).admission;
        const key = stored ? assignment.parse(stored.input).key : lineup[turn.seat];
        const player = registry.get(key);
        if (!player) {
          throw new Error("Original responder unavailable");
        }
        yield* address.admit("lineup/dispatch/1", { key, kind: player.kind });
        if (player.kind === "sampled") {
          const store = playerJournal(target, sampledPlayer.id);
          const session = createToolSession(runtime, sampledPlayer, {
            journal: store,
            matches,
            *configure({ effects }) {
              yield* effects.install(sampledPlayer.capabilities.sample, function* (req) {
                return { ok: true, value: yield* player.sample(req) };
              });
            },
          });
          return (yield* store.read()).admission
            ? yield* session.run()
            : yield* session.start(turn);
        }
        const store = playerJournal(target, humanPlayer.id);
        const session = createToolSession(runtime, humanPlayer, { journal: store, matches });
        const state = (yield* store.read()).admission
          ? yield* session.run()
          : yield* session.start(turn);
        if (state.state === "waiting") {
          player.present(turn, function* (choice) {
            yield* pending(target);
            yield* session.respond(state.grant, { ok: true, value: choice });
            yield* session.run();
          });
        }
        return state;
      } finally {
        dispatching = false;
      }
    },
    choice,
    *deliver(target: Offer) {
      const s = yield* choice(target);
      if (s.status !== "completed") {
        throw new Error("No committed choice");
      }
      return yield* game.respond(target.grant, { ok: true, value: s.value });
    },
  };
  return {
    ...match,
    /** Run until the board is terminal or the selected responder needs attention.
     * A human submits via its bound response function, then the owner continues. */
    *play() {
      while (true) {
        const board = yield* match.drive();
        if (board.state !== "waiting") {
          return board;
        }
        const { offer } = yield* current();
        const player = yield* match.dispatch(offer);
        if (player.state !== "completed") {
          return player;
        }
        yield* match.deliver(offer);
      }
    },
  };
}
