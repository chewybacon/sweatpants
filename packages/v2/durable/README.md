# Replay-first recovery

`createRecovery` builds a scoped API over a bound `GuestWork`. Its default recover
operation starts a fresh Guest, verifies each accepted request, and supplies its
recorded Outcome. Reconstruction never invokes a business handler. The result
contains the live Guest, its current Turn and the number of accepted outcomes
reflected in that Turn. The executing scope owns Guest disposal.

`createCheckpointMiddleware` is ordinary `OperationMiddleware` over that API.
For a compatible checkpoint it restores evaluator state and replays only the
accepted suffix. Missing/unsupported checkpoints delegate to the replay default.
Outer policy can remove the checkpoint from the plan to force full replay. Errors
from a supported restore propagate; corruption does not silently become replay.

Capture is optional. The default returns undefined; the middleware asks its
checkpoint adapter to capture a suspended Guest it owns. Completed Turns do not
need a checkpoint. Snapshots contain evaluator state, while the recovery envelope
binds it to a program identity, accepted position and receipt. Unknown Guest
implementations remain replay-capable without implementing capture or restore.

## Ownership and trust

Plans are supplied by a trusted host with immutable accepted history. Receipt
identities must uniquely identify immutable accepted entries; their authenticity
and contents are not established by this package. The program identity must pin
code, bound input and replay-relevant configuration. The request comparator is
owned by the host's domain protocol. Replay requires retained history and
reproducible computation between requests.

Validation checks contiguous sequences, distinct receipts, program identity and
checkpoint position/receipt. Each replayed request must match its accepted entry.
These are consistency checks, not authentication, journal admission or a substitute
for wire decoding. When using low-level recovery directly, a host persists Outcomes before resuming
the Guest and updates
the returned position/Turn after each newly accepted outcome. Capturing a stale
Recovered value is not a way to discover the Guest's actual journal position.

Scope finalizers dispose acquired/restored Guests after success or replay failure.
An evaluator owns cleanup during a failed/interrupted restore before it returns a
handle. Disposal must not run logical workflow cancellation.

## Journal-owned activation

`activateJournal(composition, recovery.operations, journal)` owns one bounded
activation in a child scope. It reads accepted history, recovers the Guest, and
atomically records either a pending request (with an optional checkpoint) or the
completed result. Its return value is `Activation<Result, Request>`. The scope
joins physical Guest disposal before returning. It only delivers logical cancellation
when that intent is already recorded. A persisted terminal result returns without
acquiring an evaluator.

The host delivers the pending request and calls `journal.accept(id, outcome)`.
Acceptance records the outcome without advancing computation. A fresh activation
then reconstructs from accepted history. Callers do not update recovery positions
or retain a live Guest across activations. Replay and checkpoint middleware share
this path; handler execution remains outside it.

`Journal` is the storage capability. `@sweatpan.ts/storage-memory` implements it
with revision checks, stable pending identities and duplicate acceptance checks.
The host must bind the journal to the correct execution and program, decode wire
values, and decide how to handle uncertain external effects. Revision checks
reject stale commits; they do not provide distributed leases or fencing.

## Root cancellation control history

A `RootCancellation` records the unanswered request, its ID, the accepted-history
position and first reason. It is control data, not an accepted domain failure.
Replay reconstructs the original request, validates it, calls `guest.cancel` there,
then resumes the accepted cleanup suffix. An evaluator without cancellation support
rejects reconstruction explicitly. Assembly must select a capable evaluator.

Current checkpoint formats only anchor accepted outcomes. Cancellation recovery
therefore falls back to replay even with checkpoint middleware installed, and
activation does not capture checkpoints while unwinding. Supporting checkpointed
unwinding requires an explicit control-history anchor and evaluator support.

The optional journal cancellation capability atomically records intent and revokes
the current delivery. Activation drives cleanup through its existing park/complete
path, committing cancelled completion (including a diagnostic failure string when
unhandled cleanup fails). Successful completion cannot override cancellation.

## Journal binding and backend transactions

`createJournalBinding` owns acceptance, cancellation and owned-child decisions
internally. Storage adapters implement `JournalBackend`; they do not call individual
transition helpers or publish transition results themselves.

The port supplies asynchronous-capable transaction-local `JournalRecords` operations.
Resolve external dependencies before entering the transaction. Only storage operations
may suspend inside it; eligibility reads and updates share one serializable ownership
domain. The backend commits atomically or rolls back, then publishes local bindings
synchronously after confirmed commit and before another transaction can intervene.
A separate inspect call is not authority for a later commit.

Transaction bodies receive `JournalTransaction<Y>`, exposing record access and
an operation for registering local commit obligations:

```ts
const result =
  yield *
  backend.transact(function* (transaction) {
    yield* transaction.onCommit(() => publishBindings(staged));
    return yield* work(transaction.records);
  });
```

Registration happens when the operation advances. The interpreter consumes its
opaque `TransactionInstruction`; only native storage yields reach the scheduler,
and the body's result remains inferred. Registration operations can be composed
with existing callable middleware. Constructing an unused operation has no effect;
foreign or closed transaction registrations reject. Publications run in registration
order, while rollback discards them.

Adapters use `createJournalTransaction<Y>()` once per transaction. Its `run(records,
work)` interprets the body; after confirmed database commit, `publish()` runs
synchronously before any suspension or release. `close()` runs on every exit and
discards retained registrations. It does not commit, roll back, or release database
resources. Those physical responsibilities remain with the adapter, including joining
an asynchronous commit during disposal. Unknown commit outcomes still require
reconciliation.

Publications are trusted synchronous, nonthrowing local bookkeeping, not remote
notifications or asynchronous effects. If one throws, later publications do not run;
the database is already committed and must not be reported as rolled back. The
interpreter forwards native iterator behavior without adding guarantees for arbitrary
yielding JavaScript finally blocks or nested database transactions.

Each open has fresh trusted projection bindings. The binding registry is staged
inside the transaction decision and published to the assembly only on success.
Stored data contains no evaluator handles, projections or stop callbacks. Reacquire
children from the owning root with the pinned program/input before running them.
Neither a decoded record nor an arbitrary program string validates authored types.

## Root invocation admission

Owned journals expose `admit(program, input)` for trusted normalized root input.
The existing transaction boundary checks program identity and pins input exactly once,
incrementing revision without adding an accepted effect row. Equal submissions use
configured domain equality and return the stored value; conflicting input rejects.
Admission remains visible in snapshots after completion or cancellation. It rejects
first admission after execution has advanced and rejects owned children, whose input
is already pinned by `ensureChild`. Journals used directly without input admission
continue to work; a tool host requires admission before acquiring its body.

Schema validation belongs outside this transaction. `@sweatpan.ts/tools` provides
`admitTool` for that boundary; recovery consumes stored normalized input directly.

## Ordered owned groups

`ensureChildren` atomically binds a nonempty, ordered sibling group to one pending
parent request. `ensureChild` uses the same path with one child. Reacquisition checks
count, order, program identities and pinned inputs. The original pure projection is
retained within an open assembly; reopening requires rebuilding trusted bindings.

Children advance independently through ordinary hosting. Completed siblings stay
completed across recovery. The final child completion and one projected parent
acceptance commit together, with results in declaration order. A projection exception
rolls back that transaction. All ownership records must share one transaction domain.

Parent cancellation fences eligible siblings and descendants atomically, then waits
for every child's logical cleanup before advancing parent cleanup. Critical and cleanup
scopes retain their existing protection. Independent child cancellation also requests
parent cancellation and fences siblings; protected calls require explicit reconciliation.
Delivery exceptions leave attempts unsettled. An authored failure Outcome is ordinary
result data unless the author or hosting policy interprets it otherwise.

`ensureChildren({ join: "race", ... })` pins the first terminal completed child's
identity in the request record and fences eligible losers in that same transaction.
The join policy is immutable on reacquisition. Projection receives a singleton winner
array only after all siblings become terminal. Parent cancellation takes precedence;
loser cleanup failures follow cancellation/reconciliation rules. The default `"all"`
continues to project all values in declaration order. Neither policy turns delivery
exceptions into accepted results.

## Pre-delivery conflicts

`JournalConflict` distinguishes obsolete revision writes, participant registration,
attempt acquisition and initial owned-group acquisition from other failures. Direct
journal calls still throw. A host may reread current authority and reactivate after
this error; it must not infer permission to redeliver an effect. Invalid grants,
settlement rejection, replay divergence and storage failures are not this signal.

## Attempt command interception

`createAttempts(composition, name, journal.attempts)` exposes whole begin/settle
commands as an optional ordinary Api. This is an assembly/transport boundary, not
middleware inside a journal transaction. An observer can throw after `next` has
committed; failed acknowledgement never authorizes redispatch of external work.
Atomic transitions, projections, commit publication and record access remain private.

## Read-only owned-tree navigation

`JournalReader.readChildren(requestId)` returns retained child links in
declaration order. Resolve each stored program before interpreting its
payload. Use [tree streams](../hosting/src/journal-tree-stream.ts) for a
read-only traversal. Each node has its own revision.

`readAcceptedHistoryPage(execution, snapshot.history, after, limit)` reads a bounded
page from the accepted prefix captured by `journal.read()`. It verifies execution,
position and receipt in the supplied cursor, contiguous entry sequences and the
captured final receipt. The result contains `entries`, an `after` cursor and
`caughtUp`. Consumers advance their cursor after applying the complete page.
Keep the same captured `snapshot.history` while rebuilding one view, then obtain a
fresh snapshot to include later acceptances. Hosting presentation and recorded-chat
history reconstruction share this helper.

## Descendant answer ingress

`owner.openDescendantInteractions(executionId)` opens only request/answer methods for
an existing descendant at any depth. It walks persisted reverse parent links back to
the supplied owner, verifying every edge against the retained parent's child entry and
the child's pinned program in one transaction. It rejects missing, unrelated, cyclic
or inconsistent ancestry, and rejects the owner itself. Use `owner.interactions` for
that execution's own questions.

Unlike `openChildInteractions<Q, V, E>(id, expectedProgram)`, this operation supports
arbitrary depth and does not assert a typed child protocol. Both return only narrow
request/answer authority, never an executable child journal or recursive mutation API.
`JournalReader` exposes neither opener. All handles remain connection-bound.

The ancestry walk costs O(depth) record/link lookups, not a scan of accepted parent
history. It creates no child, installs no result projection and performs no Guest work.
Historical answers remain reachable while retained ownership evidence exists. Missing
or pruned evidence fails; there is no fallback to a frontend frontier or cached path.
Ancestry validation and later answer acceptance are separate transactions; the exact
resolution grant is still rechecked when the answer is submitted.
