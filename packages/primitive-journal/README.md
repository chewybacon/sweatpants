# Legacy iterator journal

See [the example](src/example.ts) and [driver](src/driver.ts). The driver
accepts a handler outcome before resuming the iterator. On restart, it replays
accepted outcomes and blocks unsafe attempts with missing results.

Run `pnpm --filter @sweatpants/acceptance test primitive-journal/independent.acceptance.test.ts`.

**One live local writer per execution.** A previous process must be gone before
restart. There are no mandates, fencing tokens, remote settlements, concurrent
owners, children, checkpoints, durable cancellation or resource cleanup protocol.
The afterAccepted callback is a trusted fault-injection seam and must not mutate
its argument. SQLite read validation scans history; this is not a performance
claim or a migration for existing databases.

Provenance: effect-gh `8591d9418d58a0557f165fcfdfd857626070d70e`,
`packages/core/src/primitives.ts` and `packages/lab/src/journal/*`, plus the small
iterator/middleware helpers. Imports and formatting were adapted to this repo;
the journal algorithm and schema were retained.
