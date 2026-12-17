# Live guest ownership

An authored computation yields domain requests. A Guest advances that computation
through native operations and returns Turn data. The native runner must execute
the advancement operation, not delegate directly into the authored iterator.

`createScopedGuest(work)` is lazy: neither construction nor acquisition invokes
work. `start()` creates and first advances its iterator; `resume(outcome)` advances
only a suspended iterator. Completion and advancement failure are terminal.
Commands are checked when their operations execute. Synchronous reentrant
advancement/disposal is rejected; this driver has no asynchronous command queue.

`close()` is idempotent and invalidates the live handle. It drops the iterator
reference without calling return or throw, including before first advancement.
It never runs authored finally blocks. Those blocks can still run during normal
explicit advancement and can yield domain requests like the rest of the body.
Discarding an iterator is not a serialization or snapshot mechanism.

Native resources belong to acquisition and its surrounding lifetime. Use
`runtime.using(acquire, activate, release)` (or native scope ownership) so release
closes the Guest and releases its worker, transport or evaluator resources.
The iterator body must not acquire physical resources whose only release path is
its authored finally: disposal deliberately does not execute that code.

## Logical root cancellation

`Guest.cancel` is optional evaluator support; it returns the same `Turn` union as
start/resume. The TypeScript evaluator abandons unprotected body iterators and
runs registered `scope.ensure` cleanup in reverse order. Cleanup requests become
suspended turns; resume supplies their outcomes. Repeated cancellation preserves
cleanup already in progress, and completion remains cancelled after it drains.
Cleanup failures are retained as diagnostic data while remaining cleanup is attempted.
Abandoned iterators receive no exception and skip JavaScript `finally` blocks.

## Scoped execution drivers

`createExecution(composition, name)` exposes `operations`, `around` and `install`.
Operations resolve the Guest in the executing scope and fail if none is installed.
The cancellation method is available to middleware even when an installed evaluator
cannot cancel; the unsupported driver rejects only when cancellation is invoked.

`install(guest)` registers physical disposal of that exact Guest in the current
scope, then binds its methods. Child scopes inherit middleware and can install a
different Guest. Middleware may call `next` inside a child override, deliberately
replace results or short-circuit advancement. Sibling bindings remain isolated.
One driver may be installed per scope; failed installation still disposes the
supplied incarnation when that scope exits.

A captured operations facade is not a captured continuation. Checkpoint adapters
must receive the raw Guest identity. Scope cleanup calls that raw Guest's `close`
directly rather than redispatching through an overridable facade; explicit calls
to `operations.close()` remain interceptable. Guest close must remain idempotent.

## Registered logical scopes

[Scoped Guests](src/scoped-guest.ts) join nested scopes before resuming the
caller. Each frame drains registered cleanup in reverse order before returning
a result or propagating failure. Cancellation preserves any cleanup already
running, including nested work. Replay reconstructs registrations from the
pinned program and accepted outcomes. Reacquire physical resources on restart.

## Critical body regions

`scope.critical(work)` defers logical cancellation until the region exits. It retains
the inferred result and creates no new cleanup lifetime: `scope.ensure` inside the
region registers on the existing logical scope.

```ts
const hold =
  yield *
  scope.critical(function* () {
    const acquired = yield* reserve();
    yield* scope.ensure(function* () {
      yield* release(acquired.id);
    });
    return acquired;
  });
yield * useReservation(hold);
```

If cancellation arrives while reserve is pending, intent is recorded immediately,
but the reply remains eligible. Recovery reconstructs the same mask, accepts the
reservation, registers release, then unwinds before useReservation begins. Nested
critical regions restore the outer mask; nested lexical scopes retain its protection.
A child invocation owned by a critical region is joined rather than cancelled by
its parent's cancellation request. Registered cleanup already has this protection.

The boundary records the outermost critical region identity independently of the
body/cleanup phase. Replay validates it alongside the scope/frame identity. Protected
attempts are omitted from logical-cancellation abort notifications. Explicit grant
invalidation/reconciliation remains a separate administrative capability.

This does not mask native host shutdown: local IO and physical resources can still
be stopped. An unsafe attempt remains occupied after interruption. A critical region
waiting for a reply or reconciliation can delay logical cancellation indefinitely;
no timeout silently grants permission to redeliver it. Critical is not a database
transaction, a guarantee against process loss, or exactly-once external execution.

## Evaluator checkpoint capability

CheckpointAdapter is optional capability composition around the shared Guest.
It captures owned suspended Guests and restores a snapshot to a Guest plus its
current Turn. Ordinary acquisition remains GuestWork and does not advance code.

The evaluator owns snapshot decoding, source/runtime compatibility and partial
restore cleanup. The durable host owns accepted history, checkpoint anchoring,
replay policy and the returned Guest's lifetime. After uncertain advancement,
[execution-worker](../execution-worker/README.md) discards the incarnation and
recovery reconstructs a fresh Guest from accepted history.

## Pinned program acquisition

`ProgramInvocation<Input>` is the data boundary for acquiring a program:

```ts
interface ProgramInvocation<Input = unknown> {
  readonly program: string;
  readonly input: Input;
}
```

`program` is the immutable reference stored by the journal. It identifies the replay
contract: executable code and dependencies, evaluator semantics, request/result
encoding, effect alias mappings and replay-visible schema/transform contracts. A name
such as `research` is a lookup alias, not sufficient identity for durable recovery.
Assembly/tooling chooses how references are generated and verified; this package does
not hash JavaScript functions or interpret a manifest format. Declared revision tokens
are compatibility assertions by trusted assembly, not verified artifact hashes.

`input` is the normalized value already pinned by admission. It is per invocation,
not part of the reusable program identity. Acquisition may decode the transport shape
but must not repeat the author's admission transformations. Execution IDs, grants,
receipts, journal positions and worker incarnations remain separate identities.

An ordinary scoped API can accept this value and return a Guest. Placement middleware
may change local/worker routing, transport, endpoint, credentials or native runtime
adapter without changing the reference, provided the evaluator and exchange semantics
remain compatible. Handler instances and external observations are supplied by hosting;
accepted outcomes replay from history. Changing the declared effect contract requires
a new program reference even if effect keys remain the same.

Fresh acquisition and supported checkpoint restoration must both resolve and verify the
same pinned program before creating a Guest or restoring evaluator state. Checkpoint
format is a separate optional capability: recovery may replay when a saved format is
unsupported; a supported restore failure remains an error. A terminal journal needs
no executable artifact to return its accepted result.

`createProgramExecution` binds an invocation to one resolver for both paths:

```ts
const execution = createProgramExecution({
  invocation, // { program, input } from journal admission
  resolve: programs.operations.resolve,
  checkpointFormat, // omit for replay-only execution
});
// Supply execution.acquire to recovery; install checkpoint middleware only when
// execution.checkpoints is present. Placement can wrap these same capabilities.
```

The resolver returns `ResolvedProgram`: the selected artifact's actual `program`
reference, an input-bound `acquire`, and optional `checkpoints`. It may perform lookup
and verification but must not acquire a live Guest. The helper compares that reference
with the pinned invocation before entering either evaluator path. It does not derive
artifact hashes or verify that trusted resolver implementations honor their metadata.

Each acquisition or restoration resolves afresh. Capture does not resolve again: it
uses the adapter that created that exact Guest, including restored Guests. Foreign
Guests and fresh Guests without the selected capture format return no snapshot.
Restoration requires the advertised format to exist on the selected artifact. Missing
formats and supported restore failures propagate; fallback to replay belongs to recovery
middleware's saved-format selection, never to an uncertain restore operation.

The caller's scope owns Guest disposal and evaluator resources. The invocation wrapper
is frozen when bound; its already-normalized input remains caller-owned and must stay
immutable. Use `createProgramResolver(composition, name, driver)` for scoped
artifact selection and placement middleware. Pass `resolver.operations.resolve`
to [program execution](src/program.ts).

## Generic evaluator kernels

`Kernel.prepare` binds a program and input without starting authored code.
It returns `acquire` and optional `checkpoints`. Each acquisition creates an
independent Guest. Keep the program and input immutable.

```ts
const kernel = createKernel(runtime.composition, "evaluator", driver);
const prepared = yield * kernel.operations.prepare(program, input);
```

Use `recovery.execution.around` to intercept Guest methods while preserving
object identity. Replacing the Guest can silently disable checkpoint capture.
A wrapper must unwrap on capture and rewrap on restore.

The [TypeScript kernel](src/scoped-kernel.ts) is replay-only and runs trusted
code without sandboxing. Lua supports checkpoints. The kernel checks evaluator
compatibility, the resolver verifies the pinned artifact and the journal
establishes acceptance. Checkpoint bytes alone cannot prove journal provenance.
Acquire shared workers or connections in an outer scope.

## Capability replies and authored control flow

Capability delivery carries a domain `Outcome` as the successful Guest reply:
`{ ok: true, value: domainOutcome }`. The inner result describes capability success
or rejection; it is data for authored code. A program may branch on that result or
explicitly unwrap it and throw. That control-flow choice belongs in the program,
not in a linker option or host reply adapter.

Validate participant outcomes with `grant.respond` before accepting their delivery.
`grant.handle` already returns this delivery envelope. Transport/handler exceptions
remain outside it and follow hosting's uncertainty/reconciliation rules; they must
not be converted into domain rejection. The general Guest protocol still supports
rejection for evaluator uses; it does not prescribe a capability's domain contract.
