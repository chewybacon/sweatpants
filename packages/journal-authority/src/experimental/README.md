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

The acceptance worker supplies a fresh synchronous generator and a typed handler.
Two identical repeatable record descriptors receive distinct external answers.
The driver checks the full replay chain and expected head, checks each request
against its accepted entry, then advances with its persisted outcome. Each live
acceptance discards the current guest and reconstructs from a fresh authority
plan. This deliberately trades warm continuation efficiency for one delivery
path. External effects belong only in the handler; ordinary guest code reruns.

## Recovery permission

`execution.recover-record` is an opt-in authority command. It accepts a current
program capability and the exact session/task/turn, action index, pull index,
pull ID, latest attempt ID and proposed descriptor. `replacement` is a
`BindMandateRequest`: new nonempty attachment/owner, a 1–300000 ms lease, exact
program/address/epoch/head/group expectations, a trusted-host frontier proof and
local program placement. Checkpoints are refused. The attachment must change.
The authority checks the accepted head and replayed-through index; the host must
validate the replay chain and guest frontier before submitting the proof. The
proof is a host assertion, not cryptographic evidence of guest execution. It requires one active root
strand with no cancellation, fork group or continuation checkpoint. Neither a
live task mandate nor a live session activation owner may be displaced. The
existing program capability verification fences journal incarnation, audience,
program identity, attachment and execution epoch. A caller must obtain current
attachment authority through the existing host protocol; knowing IDs is not
permission. Expiry alone does not authenticate a caller.

Only a matching repeatable record at the open frontier is eligible. Replacing
its attempt revokes prior attempts and binds the new owner in one transaction.
Lease expiry alone cannot authorize replay. Unsafe pending work stays occupied.

See the [permission checks](../../../../acceptance/__tests__/journal-primitives/recovery-permission.acceptance.test.ts)
and [process-loss cases](../../../../acceptance/__tests__/journal-primitives/recovery-process.acceptance.test.ts).
The experiment uses one sequential writer and reconstructs the full prefix
after each acceptance. Total replay cost grows quadratically. It establishes
no distributed scheduling, power-loss durability or exactly-once external effects.
