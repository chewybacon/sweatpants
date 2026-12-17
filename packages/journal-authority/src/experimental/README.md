# Sequential journal experiment

`sequential-journal.ts` is opt-in research code, with no package export or host
installation. It owns the synchronous guest, advancement, reconstruction,
reservation, handler dispatch, acceptance and completion. It never constructs a
ProgramDriver or calls the production activation/recovery/advancement loops.
Effection owns asynchronous host operations. The existing authority owns schema
validation, receipts, fencing, leases and persistence; SQLite is unchanged.

Run from the repository root:

```sh
pnpm --filter @sweatpants/acceptance test __tests__/journal-primitives/sequence.acceptance.test.ts
```

Obtain current attachment authority through the host protocol. Knowing an ID or
observing an expired lease does not authenticate a caller.

Only a matching repeatable record at the open frontier is eligible. Replacing
its attempt revokes prior attempts and binds the new owner in one transaction.
Lease expiry alone cannot authorize replay. Unsafe pending work stays occupied.

See the [permission checks](../../../../acceptance/__tests__/journal-primitives/recovery-permission.acceptance.test.ts)
and [process-loss cases](../../../../acceptance/__tests__/journal-primitives/recovery-process.acceptance.test.ts).
The experiment uses one sequential writer and reconstructs the full prefix
after each acceptance. Total replay cost grows quadratically. It establishes
no distributed scheduling, power-loss durability or exactly-once external effects.
