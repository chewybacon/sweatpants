# Scoped behavior composition

See [composition](../runtime/COMPOSITION.md) for direct decoration, scoped
dispatch and handle lifetimes.

`Api<Methods, Y>` describes actual operation-bearing methods. `createApi(name,
implementation)` can infer them directly; existing explicit value-signature calls
remain shorthand for `Operations<Signature, Y>`. Lifting is explicit in that
shorthand, so a Guest method returning `Operation<Turn<...>, Y>` is never lifted
again. Plain synchronous driver implementations are not supported.

Use portable `Operation<Result, Y>` contracts when middleware must yield host
operations beyond those inferred from a concrete generator implementation.

## Calls and ownership

An API facade resolves middleware when its operation executes. Capturing the
facade or preparing an operation does not bind it to an earlier scope. The call
passes through the selected layers, then the nearest installed driver (or the
API's default implementation). A driver replacement preserves facade interception.

Default/max middleware runs outside min middleware. Earlier max layers are
outermost; later min layers are outermost within min. Child scopes inherit parent
layers and may add their own. A layer can transform arguments and results,
suspend, call next, or return without calling next. Calling next under a child
scope resolves that child's driver without starting the middleware chain again.

Contexts can carry API facades, plain configuration, or deliberately chosen raw
implementations. Child bindings shadow parent bindings; leaving the child restores
parent lookup. A nested dependency call through a facade gets that API's own
middleware. Registered cleanup can resolve contexts and call facades in its owning
scope while shutdown waits for it to complete.

## Policy order

Put authorization outside a cache if it must run on hits. Child scopes cannot
remove inherited layers. Replacing a driver keeps interception, but handing
out the raw implementation bypasses it. Reinstall bindings on fresh executions.

## Native error recovery

`Composition.catchError(work, recover)` catches thrown errors across native API and
scope boundaries without creating a scope. Plain generator try/catch is insufficient
for failures of yielded Effect operations. Native interruption bypasses recovery;
combined native failures may also propagate unchanged. Scope ownership and cleanup
remain the responsibility of `scoped` and `ensure`.
