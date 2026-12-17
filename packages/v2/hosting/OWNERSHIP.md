# Advancement and cancellation ownership

## Owners and authority

- The journal owns accepted history, attempt eligibility, cancellation intent and
  durable parent/child relationships. Revision checks arbitrate publication of
  recovered boundaries; attempt grants arbitrate delivery and settlement.
- The caller's native scope owns a `host.operations.run()` invocation. Hosting
  owns its delivery scopes. Recovery owns acquired Guests within the selected
  scope; `installGuestRetention` extends their lifetime only to that run.
- `createOwnedActivationDriver` owns the physical executions it starts. Its scope
  closes admission, cancels outstanding executions and joins physical cleanup.
  It is optional: a request can directly own `run()`. Each start is a new native
  root with explicit capability installation, not inherited request bindings.
- `installAttemptCancellation` owns a subscription in each executing handler's
  scope. The adapter owns routing and releases its listener through scoped
  cleanup. The subscription targets the exact attempt, not the entire host.
- The environment owns admission, invocation scheduling, physical stop policy,
  signal transport and recovery triggers. It must arrange another advancement
  pass when logical cancellation or cleanup still needs work.

## Three distinct signal paths

**Physical stop:** an environment addresses a particular `RuntimeExecution` and
calls `cancel()`, or cancels its owning scope. This aborts cooperative IO and joins
physical cleanup. It records no durable cancellation. An unsafe attempt interrupted
before acceptance remains occupied. Restarting does not authorize its redispatch.
An old execution handle remains bound to that execution after a successor starts.

**Cooperative yield:** the environment installs `continuation` policy. Hosting
consults it between iterations, before acquisition, and returns after joined
cleanup. It cannot interrupt current IO or synchronous evaluation. A yield is a
scheduling disposition, not terminal workflow state or authority to retry an effect.

**Durable cancellation:** an authorized command invokes `cancel` at an observed
request. The journal atomically records intent and fences eligible attempts and
interactions, including owned descendants. Critical and cleanup boundaries retain
their authority. Only after commit may the command relay exact revoked grants.
Receiving subscriptions abort their local handler scopes; subsequent advancement
replays cancellation and drives logical cleanup. Aborting a handler can fail its
enclosing run; notification alone does not schedule that subsequent advancement.

Stopping an entire host in response to one revoked attempt is too broad: the host
may already be executing a fresh cleanup attempt. Likewise, parent/child durable
ownership does not imply that their physical runs share a native scope.

## Cleanup is a durable advancement barrier

Ordinary cancellation cannot cancel logical cleanup. Once a scope owes cleanup,
resumption must recover that phase; it cannot reopen the cancelled body or accept
its late results. Cleanup itself can accept outcomes and advance to subsequent
cleanup requests. The scope cannot settle past outstanding cleanup, and a parent
cannot pass its join while an owned child remains nonterminal. Independent sibling
branches can still advance. A recorded race winner is not a completed race join.

Physical shutdown can interrupt cleanup IO but does not discharge the obligation.
An unresolved unsafe attempt remains occupied across reopen. Reconciliation of its
original result can release the barrier; restart alone cannot authorize redelivery
or waive cleanup. Known failures requiring repair must be authored as nonterminal
repair waits. Existing thrown-cleanup-failure semantics still retain diagnostics and
can settle as failure; throwing is not a way to declare a resumable repair obligation.

## Invalidation and relay

`host.operations.invalidate(grant, reason)` fences a participant answer.
`host.operations.invalidateAttempt(grant, reason)` fences delivery through
the journal's attempt control. Both leave the workflow parked if invalidation
wins. If acceptance won, recover the existing result. To start logical cleanup,
use `host.operations.cancel(pendingRequestId, reason)` and run again. A stale
request ID must never retarget a newer request.

`AttemptNotifications` already separates sender and receiver from local execution.
Subscribe first, then inspect durable eligibility, then enter the handler under
the returned signal. A commit before subscription is detected by inspection; a
commit afterward can abort the listener. Settlement always rechecks atomically.
The adapter must finish installing its listener before `subscribe` returns.

Route signals by tenant, execution and exact grant. Authenticate remote
senders. A delayed notification must never stop a replacement or cleanup.
Lost notifications can leave I/O running, even though settlement is fenced.

Configure `revocations` on every writing store. Subscribe to the local signal
before enabling writers. Its synchronous `onCommit` producer may enqueue
detached grants only. Keep transport I/O in the subscriber. Rollback publishes
nothing. A producer failure cannot undo a commit. The signal has no replay.

Cancellation preserves critical and cleanup attempts. Explicit invalidation
can revoke them. Participant waits, repeat cancellations and repeatable
replacement do not produce new attempt notifications.
