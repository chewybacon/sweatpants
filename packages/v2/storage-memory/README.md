# In-memory journal

`createMemoryJournal<Result, Request, Value, Error, State>({ program, equals })`
creates one execution's `Journal`. It uses no native scheduler protocol and can
be supplied to `activateJournal` under either runtime adapter.

- `read` returns a detached snapshot.
- `park` checks the expected revision and records a pending request plus an
  optional checkpoint. Recovering an unanswered request preserves its identity.
- `accept` appends the pending outcome and clears the pending request atomically.
  An identical duplicate returns the original accepted entry; a conflicting
  duplicate or unknown request identity fails without changing state.
- `complete` checks the expected revision and records the result. It rejects
  completion while a request remains unanswered.

Each mutation commits synchronously within one generator step. Checkpoint anchors
must match the program, accepted history length and latest receipt. Request IDs
also serve as accepted receipts. They identify deliveries, not authorization.

All stored data must support `structuredClone`. Inputs are cloned before commit,
and reads and returned entries are detached from stored state. Supply a pure
`equals` function that compares domain requests and outcomes by value; duplicate
acceptance uses that same equality policy.

This is process-local storage for assembly and acceptance journeys. State is lost
when its process ends. Revision checks reject stale activation commits but do not
constitute distributed locking. Callers are trusted: this API does not validate
wire schemas, authenticate replies, or prove checkpoint contents are correct.

## Reopening retained records

`createMemoryJournalStore<Result, Request, Value, Error, State>(options)` retains
one owned tree independently of its handles. `store.open()` returns a fresh typed
root journal with an empty projection registry. `createMemoryJournal(options)`
remains the convenience form for creating a store and opening it once.

```ts
const store = createMemoryJournalStore<string, string, string, string>({
  program: "booking:v1",
  equals,
});
const first = store.open();
// Dispose the host using first; retain only the store for the next assembly.
const recovered = store.open();
// Assemble recovery/hosting with recovered and the same pinned program.
// Rebind owned calls through recovered.ensureChild(id, { program, input, outcome }).
```

Each open has independent code bindings over shared authoritative records. Previously
opened handles remain valid and observe current records; reopening does not revoke
an attempt, cancel a workflow, or dispose a host. The caller owns host lifetimes.
Reacquiring an owned call validates its recorded program/input and binds the supplied
projection in the new assembly. Access starts at the root: there is no arbitrary
child-ID open that could bypass parent-call rebinding. Within an assembly, the first
projection for a child remains selected.

## Transactions

The store stages changes to touched records and publishes them synchronously.
A failed projection or clone leaves the tree unchanged. Reinstall projection
bindings after reopening. A child result and its parent acceptance commit
together. Separate answer commands can succeed independently.

See [journal operations](../durable/README.md) for admission and owned groups,
and [hosting](../hosting/README.md) for attempt grants and participant answers.

## Activation intent

`store.activations` exposes root-tree `read`, `request`, and compare-token
`acknowledge` commands. Journal writes publish a fresh coalesced token with the
staged records; failed transactions publish neither. Child changes target the same
root intent. Recovery-only refresh of an existing pending revision/checkpoint
preserves the token. Reads and acknowledgement do not create new intent.
Intent remains process-local and independent of any live Host or output reader.
See [deployment reconciliation](../deployment/README.md) for ownership and scheduling.
