# Scoped handoffs using existing execution contracts

This executable design experiment composes existing `Execution`,
`ExecutionState`, `ExecutionBoundary`, and `Exchange` types. It introduces no
production API or task lifecycle protocol. `handoff.mts` performs one exchange
and resumes its owning execution; the caller owns serialization and disposal.
A Flow can drive that same handoff repeatedly until its execution terminates.

## Run

From the repository root:

```sh
NODE_OPTIONS=--conditions=development node --import tsx --test experiments/workflow-kernel/scoped-handoffs/__tests__/handoff.mts
pnpm exec tsc --noEmit --strict --skipLibCheck --target es2022 --module nodenext --moduleResolution nodenext --allowImportingTsExtensions experiments/workflow-kernel/scoped-handoffs/handoff.mts experiments/workflow-kernel/scoped-handoffs/__tests__/handoff.mts

python3 experiments/workflow-kernel/scoped-handoffs/build.py
node --import tsx --test experiments/workflow-kernel/scoped-handoffs/__tests__/shared-cells.mts

NODE_OPTIONS=--conditions=development node --import tsx --test experiments/workflow-kernel/scoped-handoffs/__tests__/scheduler.mts
```

## Durable time: declared, not implemented

`timers.mts` is the experimental contract for `sleep(durationMs)`,
`timebox(durationMs, body)`, and `deadline(atMs, body)`. The scoped Lua prelude
exposes the same operations. All currently fail with
`durable_timer_not_implemented` before starting a body or emitting an effect.
This does not add TS compiler lowering or timer support to the ordinary kernels.

`DurableTimerWakeupPort` declares the missing hosting edge and fails closed.
It takes only journal-accepted wait identity and an absolute deadline, using the
existing `WaitDescriptor`. There is no driver. Its code documents crash-safe
arming, reconciliation after acceptance, duplicate/late wakeups, and authority
settlement ordering. The existing journal wait resolver's process-local delay
is not a shutdown-safe activation wakeup. No active timer belongs in a checkpoint.

A future deadline must support this case. For a seat hold, register release immediately after reservation and before
asking the passenger. Persist the hold's absolute expiry once. Reopening must
never reset the clock. Order replies and duplicate or late wakeups against
the same journaled wait. Expiry cancels only the owning scope and descendants.
The parent handles the timeout. Release can suspend and must survive both
the deadline and host replacement.
