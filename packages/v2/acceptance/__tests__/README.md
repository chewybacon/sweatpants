# Acceptance journeys

Run `pnpm v2:test` from the repository root. For one journey, run
`pnpm --filter @sweatpan.ts/acceptance test <file>`.

## Move the entry point outward

- Write `*.acceptance.test.ts` against the highest public boundary that can
  demonstrate the behavior. Retire lower-level journeys once their behavior
  and type inference are covered.
- Simulate protocol peers in process. Use deterministic responses and fault
  injection. Drive real public operations to produce accepted history.
- Own and dispose test resources. Share fixtures through `@sweatpan.ts/testing`.
  Keep [dual-runtime assembly](runtime/assembly.ts) here so the portable testing
  package stays independent of both native adapters.
- Follow the [testing rules](../../AGENTS.md#testing). Keep empty collections
  failing. Reopening retained state demonstrates recovery in process only.

See [one booking across four consumers](applications/programmable-consumers.acceptance.test.ts)
and [independent resolution and observation](applications/durable-programming-model.acceptance.test.ts).

## Concrete activation consumers

The [request journey](applications/request-consumer.acceptance.test.ts) uses
in-process requests. Disconnecting can leave an unsafe attempt occupied.
Resuming gives no permission to retry it.

The [sweep](applications/sweep-consumer.acceptance.test.ts) and
[file chat](applications/file-chat-sweep.acceptance.test.ts) journeys use one
caller to schedule ticks. They exercise SQLite reopen and cooperative cleanup.
Concurrent ownership, deployed scheduling and process failure require separate evidence.
