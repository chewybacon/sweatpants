# Foundation contracts

Import computation
`success`/`failure` constructors from `/computation`: the existing root constructors
belong to the parser, whose failure carries `issues` rather than an arbitrary `error`.

## Two execution lifetimes

`RuntimeExecution<T>` is the Promise-facing handle returned by `Runtime.start`:
await its result or cancel and await cleanup. Foundation's existing
`Execution<Request, Reply, Output>` is a resumable cursor: cancellation can reach
another boundary, and physical disposal is separate. Their signatures and
cancellation semantics differ, so they are not aliases. Primitive-journal retains
`Execution` as a compatibility alias for `RuntimeExecution`.

## Encoding is a separate contract

The primitive journal owns its `encode` and `parseOutcome` functions. Foundation's
`canonicalJson` validates and detaches values, checks Unicode/cycles/property
descriptors, and accepts null-prototype objects. The prototype encoder has different
admission rules: for example, it rejects null-prototype objects, accepts lone
surrogates, and reads enumerable values through `Object.entries`.
