# Play tic-tac-toe

From the Sweatpants root, with the repo’s Node 24.22 toolchain:

```sh
pnpm --filter @sweatpan.ts/acceptance play:ttt friday human human
# With Pi provider credentials and installed catalog model slugs:
pnpm --filter @sweatpan.ts/acceptance play:ttt exhibition opus sol
```

[play.ts](play.ts) is the complete local app. It imports the example’s [Node/SQLite assembly](local.ts), the game definitions and Node’s terminal reader. The assembly drives the referee through one configured `createToolHost`. Its [sampler](sampler.ts) reads the terminal response from a `ModelProvider` supplied by `createPiAiProvider`. No journal, session or database connection imports. The command takes a game ID and an X/O lineup. Reuse the ID to continue a game. New turns use the current lineup. A turn already offered to a player still belongs to that player: finish it with the original responder available, then change seats. A committed reply is delivered without another decision. `LINEUP_DB` selects the SQLite file; `OPUS_MODEL` and `SOL_MODEL` override the demo catalog slugs. Human/human needs no provider credentials. The terminal is a trusted local participant, not a multi-user authorization service.

```ts
const opus = app.host(sampledPlayer, { id: "player-opus", model: opusSlug });
const sol = app.host(sampledPlayer, { id: "player-sol", model: solSlug });
const game = app.program(referee).onElicit("pickMove", { X: opus, O: sol }, (turn) => turn.seat);
const result = await game.run("exhibition", {});
```

A hosted player is independently addressable: `await sol.invoke("practice-1", turn)`. Its request IDs are scoped to the player; retrying a committed request reuses its answer. New requests are independent decisions, not shared history. The same handle can be seated in several games, including games run by a different local host. Keep the player’s host open while those games use it.

Set `X: null` to leave that seat's questions with the caller. The host does not need to know whether the caller is a person, a UI or another program. `run` then yields control back to the application with a typed question and `respond(move)`; run again after answering. Both model seats run headlessly to completion. The local host currently supports one routed elicit per program, in-process sampled responders and a trusted human caller; it does not implement remote agents or HTTP.

## Lower-level reference rig (not required to play)

[`game.ts`](game.ts) contains the referee and the players. The referee asks `yield* ctx.elicit('pickMove', turn)` for both X and O. The sampled player declares `.samples()` and calls `yield* ctx.sample({ prompt, schema: move })`. The human receives the same turn and a callback bound to this offer. Neither author opens a journal.

```ts
const match = openMatch(runtime, db, matchId, players, { X: "opus/1", O: "sol/1" });
yield * match.play();
```

`players` maps versioned configuration references to implementations: for example, `{ kind: 'sampled', sample: request => sampleJson(provider, request) }` for each model or `{ kind: 'human', present(turn, respond) { ... } }` for a seat-authorized picker. Changing a seat affects only future dispatches. The host, not the browser, owns the match object and credentials. Send a human only their turn and bound answer capability. Submitting `respond({ position: 4 })` records their choice; the owner explicitly calls `play()` to continue. No HTTP endpoint or authentication service is supplied here.

[`match.ts`](match.ts) separates recording a player's result, settling the exact referee offer, and driving the board. After reconnect, supply the current lineup, the same match ID and database, and the responders needed for outstanding work. The lineup is not stored; each dispatched request retains its own addressee. Version the reference when changing a configuration's meaning. An occupied model attempt with unknown outcome is not a license to sample again. Keep one command owner per match; this example is not a distributed worker scheduler.

See [the public acceptance journeys](../../__tests__/applications/pick-move-lineup.acceptance.test.ts) for four lineups, persisted choices, wrong targets, contention, malformed and occupied moves, and scripted model traffic through the real SDK. No live provider is required.
