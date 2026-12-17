# Scoped composition experiment

These examples use the legacy `@sweatpants/standard-durability` packages.
For v2, see [scoped composition](../../packages/v2/standard-durability/README.md).

- [Conversation](conversation.ts) uses context to supply model bindings.
  See the [Effection example](effection-example.ts) and [Effect adapter](effect-adapter.md).
- [Payments](typed-api.md) shares one declaration across Guest and host bindings.
- [Chat](chat-app.md) combines a provider, SQLite and scoped output middleware.
- [Tool context](tool-context.md) and [builders](tool-builder-authoring.md)
  apply the same model to flight booking.

Run `pnpm exec tsc -p experiments/standard-durability/tsconfig.json` and
`pnpm --filter @sweatpants/acceptance test __tests__/standard-durability/composition.acceptance.test.ts`.

## Proposed semantics, using Effection as the reference

- Plain `yield*` shares the caller's scope. `scoped` creates a child owner.
- Context lookup uses the executing scope; child assignments leave parents intact.
- An API facade, or an unstarted operation, does not capture its creation scope.
- Middleware inherits. Default/max middleware surrounds terminal/min drivers.
  Earlier/ancestor max middleware surrounds later/descendant max middleware;
  later/descendant min middleware surrounds earlier/ancestor min middleware.
- Driver installation is terminal, exactly once per scope. Children may override.
  All API calls still go through middleware; context access must not hand out a raw
  driver as a way to evade it.
- `ensure` registers cleanup in the caller's scope. Child cleanup finishes before
  the parent resumes after `scoped`. Native cleanup-error behavior still needs
  comparison; this sketch does not promise portable multi-error aggregation.
- No foreign-scope binding or raw scope destruction is exposed yet. These require
  explicit ownership semantics and are unnecessary for this example.

Example results, now checked against both runtimes:

1. `primary: acme: Hello`
2. `alternate: preview: Hello from the child`
3. `primary: acme: Hello again`

Parent middleware should surround all three calls. The child cleanup precedes the
third call, and application cleanup precedes overall completion.

## Durability boundary

This composition contract is useful beneath durability; it does not establish it.
Contexts and middleware installations are reconstructed, not automatically stored.
Live handler middleware transforms the outcome before acceptance. Replaying an
accepted outcome must not execute that live handler again. Replay observation is
a distinct hook. Native disposal is distinct from a persisted logical Stop.

An open design question is which bindings need pinned identity when they affect
request reconstruction. No implicit serialization of contexts is proposed.

Portable cleanup uses `composition.ensure`. JavaScript generator `finally` around
a native suspension is not specified as a cross-runtime cancellation finalizer.
Native error channels remain native; use explicit Outcome values for portable
expected failures rather than assume JavaScript catch intercepts native failures.
