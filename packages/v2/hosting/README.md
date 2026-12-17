# Hosted effect execution

See [advancement and cancellation ownership](./OWNERSHIP.md) for the primitive
boundaries, environment assembly obligations, relay targeting and current limits.

`createHosting(composition, { name, recovery, journal, attempts, handle })` composes
journal activation with an effect handler. Call `host.operations.run()` in a native
runtime scope. Handle each [run result](src/contracts.ts), including cooperative yield and blocked children.

[Local resource requests](src/program.ts) bypass external delivery.
External attempts follow these steps by default.

1. Activate from accepted history, park a request and dispose the computation Guest.
2. Commit an attempt grant before invoking the handler.
3. Set `host.delivery` in the handler's child scope and call `host.operations.handle`.
4. Accept the returned Outcome through the grant and receive an acceptance receipt.
5. Activate again using only accepted history.

A handler returns a domain `Outcome`. If it throws or delivery stops before
settlement, the attempt stays occupied. Use the stable request ID for external
idempotency where supported. Each replacement gets a new attempt ID.

## Explicit replacement

An occupied run returns the observed grant. Only `run(grant)` can replace
that exact attempt, and both recorded and current retry policy must allow
`repeatable`. The default is `unsafe`. Reconcile uncertain external work
before retrying. Revocation fences settlement but cannot undo a service call.

An identical settlement recovers the receipt. A different result conflicts.
After a lost acknowledgement, read accepted history before doing more work.

## Scoped hosting middleware

Install `installHostingMiddleware` inside each native root. It configures each
host run in that scope, including tool children. A fresh `runtime.start` needs
its own installation.

`installGuestRetention(runtime.composition, host, recovery, journal)` keeps one
continuation alive through delivery until the run exits. Each activation still
checks the accepted prefix. Use the same recovery and journal as the host.
Retention neither grants exclusive ownership nor survives shutdown.

## Typed send and return addresses

A framework can build an exchange with the library supplied to `createProgram`
on `@sweatpan.ts/hosting/program`:

```ts
function* exchange({ deferred, send }, seat, flight) {
  const reply = yield* deferred(seat);
  yield send(seat, { request: flight, replyTo: reply.address });
  return yield* reply;
}
```

The principal's `inbox(seat).messages()` returns the normalized request and
a serializable return address. An operative can send a wire outcome from
its own durable function. Declare the inbox transport as a requirement and
install it in the operative's host with `yield* effects.install(inbox.transport)`.

```ts
import { send } from "@sweatpan.ts/durable/program";

const desk = defineFunction({
  id: "seat-desk",
  input: z.string(),
  requires: { deliver: { seat: inbox.transport } },
  *run(code) {
    yield send(message.replyTo, { ok: true, value: { code } });
    return "submitted";
  },
});
```

Here the desk serves a single pinned message. Reconstruct the same address on
replay. The address alone grants no authority. The receiving host checks the
occurrence, binding and permission. Both the return transport and authenticated
`respond` ingress resolve the same resource. Resolution does not advance the
principal. Only the principal's read observes the resolved outcome in its history.

## Defined effect capabilities

Import `defineEffect` from `@sweatpan.ts/core` and `createEffectCapabilities` from this
package. `createEffectCapabilities(runtime, name)` creates host-owned scoped APIs:

- `install(definition, handler?)` installs a compatible default or replacement in scope.
- `api(definition)` exposes middleware over normalized context and raw successful values.
- `grant({ alias: definition })` selects typed callable capabilities and host admission.

Wire `ctx.handle` into `createHosting`, and install `host.around(ctx.admission)` before
routing middleware. Admission checks membership before delivery authority, not before
journal parking. It is deliberately composable policy, not a security sandbox.
Duplicate keys with different definition objects are rejected within one assembly.

Handlers return explicit `Outcome` data. The capability adapter validates context and
successful response values once at delivery, then carries the authored Outcome inside
a successful transport reply. Guest code can inspect both authored success and failure;
exceptions leave the attempt unsettled. Replay does not repeat delivery or validation.

For invocation-local `record` callbacks, enable `{ record: true }` on the grant,
install it during Guest acquisition and retain that Guest through delivery.
Rebuild callbacks on replay. A checkpoint cannot restore a native closure.

## Participant interactions

The registration API below is for guests with a pending-request protocol.
Tools use durable submissions instead.

Local elicitation is one durable pending operation. Supply `interactions` from the
same execution store and select waiting through scoped middleware:

```ts
yield *
  host.around({
    *deliveryMode([request]) {
      return request.kind === "approve" ? "wait" : "execute";
    },
  });
const result = yield * host.operations.run();
```

A `waiting` result includes the typed pending request and its `ResolutionGrant`.
Registering the same pending operation returns the same identity; it does not
create an executing attempt or accept a synthetic registration result. The live
Guest is already disposed when hosting returns. A UI can present this registered
request without an external creation effect.

Submit the answer through `host.operations.respond(grant, outcome)`, then run a new
activation. Identical delivery recovers its receipt; conflicting delivery fails.
Transport adapters must authenticate the participant and validate the response
before calling this trusted API. A resolution ID alone is not authentication.

`journal.accept` bypasses participant authority. Keep it off the wire.

## Participant answer ingress

Answer-only consumers can compose the existing operations without a Host:

```ts
const request = yield * journal.interactions.request(resolutionGrant);
const outcome = yield * grantedEffects.validateOutcome(request, { ok: true, value: rawAnswer });
const receipt = yield * journal.interactions.respond(resolutionGrant, { ok: true, value: outcome });
```

The application must resolve the intended execution and select its original effect
declarations. Projected contracts are discovery data, not grant authority. This direct
composition does not invoke Host middleware; authorization and routing remain explicit
application responsibilities. Validation may suspend, so the final answer operation
must recheck authority atomically. No Guest acquisition is needed.

For an existing Host, install effect-aware answer middleware in the ingress scope:

```ts
const replies = yield * installEffectReplies(host, grantedEffects, journal.interactions);
yield * replies.respond(resolutionGrant, { ok: true, value: rawAnswer });
// Structured authored failures do not become transport failures:
// yield* replies.respond(resolutionGrant, { ok: false, error: { code: "declined" } });
```

Use the installed reply view in its owning scope. An accepted answer survives
a lost response even if the owner has yet to observe it.

## Owned calls

Route a pending child through `child(pending)` before acquiring an external
attempt. Reopen the child bound to that parent request. Route its answers
to the child and let the journal publish its result to the parent.

- [All](src/owned-all.ts) joins children in declaration order.
- [Race](src/owned-race.ts) selects the first committed completion, including
  an authored decline. The winner survives reopen. The parent waits for every
  loser to finish cleanup. See [nested races](../acceptance/__tests__/applications/research-races.acceptance.test.ts).

## Activation and observation

- [Hosted activation](src/activation.ts) owns an eager native root. Cancel it
  when the application closes. Disconnecting a reader releases only that
  reader. Buffered frames and offsets live in memory for that activation.
- [Activation drivers](src/activation-driver.ts) own the executions they start.
  Use [deployment reconciliation](../deployment/README.md) to resume pending work.
- [Journal presentation](src/presentation.ts) reads accepted pages without
  advancing. Apply a whole page before moving the cursor. Deduplicate by
  receipt on retry and filter private data before publishing.
- [Tree streams](src/journal-tree-stream.ts) read one snapshot per node in
  declaration order. A single traversal can span revisions. An empty list of
  questions does not establish completion. See [tree navigation](../durable/README.md#read-only-owned-tree-navigation).
