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

Keep one command owner per [match](match.ts). Version player references when
their configuration changes. Reconcile an occupied model attempt before
sampling again. See the [dispatch tests](../../__tests__/applications/pick-move-lineup.acceptance.test.ts).
