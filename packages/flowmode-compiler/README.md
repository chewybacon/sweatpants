# flowmode-compiler

The [Vite plugin](../vite-plugin/README.md) compiles exported `createDurableTool`
generators marked `"use workflow"`. Both [Lua](../flowmode-compiler-lua/src/index.ts)
and [Scheme](../flowmode-compiler-scheme/src/index.ts) consume the same
[verified](src/verify.ts) [typed Scheme forms](src/scheme-ir.ts).
The frontend reads source without evaluating author modules.

The `scheme-data/read` and `scheme-data/values` subpaths contain pure datum
serialization helpers. Evaluators can consume those without loading Babel,
TypeScript or the frontend.

## Supported authoring

One exported tool per module, with a named generator or an inline generator
passed to `.execute`. The generator takes `(input, ctx)`. Declarations must be
static. The automatic frontend admits literal `createDurableTool` builder chains
and `z.object`, `z.string`, `z.boolean`, `z.number`, `z.null`, `z.enum`, `z.array`
and `z.literal` schemas. Schema projections are explicitly marked projections;
the SDK owns parsing. Elicitation exchanges retain the existing permissive JSON
binding descriptors and host validation, rather than claiming inferred runtime
schema equivalence.

The portable subset supports local values, branches, ordinary calls and closures,
message-only elicitation and top-level yielding `ensure` cleanup. The Lua target
rejects unsupported control forms such as loops and try/finally. Both targets must
admit a tool for automatic compilation to succeed. Unknown imports, ambient host
calls, dynamic declarations and unsupported schemas fail compilation. Local type
imports and named imports of local TypeScript helper functions are supported and
watched transitively. Aliases resolve through the same TypeScript Program and
TypeChecker that check the author source. Helpers can be synchronous or delegated
generators; imported generators do not need a `use workflow` directive. Their
bodies must obey the same subset as local functions. Primitive parameter aliases
are resolved by the checker; structural types, unions and generics retain source
checking and use the IR's JSON representation. Runtime schemas remain authoritative
at exchange boundaries.

Helper modules admit function declarations, interfaces, type aliases, and named
imports. Module initialization, module-level values (including `const` objects),
side-effect imports, re-export barrels, defaults, namespaces, runtime import cycles,
dynamic imports and arbitrary package runtime imports are rejected. Package inputs
follow the workspace dependency build. Resolution uses NodeNext; Vite rejects a
runtime import if its resolver selects a different file. Aliases/export conditions
that disagree with this resolution policy are not silently accepted.

All helper bodies are validated before unreachable functions are removed. Imported
functions are included once per source symbol; calls remain calls, not substituted
bodies. Captured mutable locals share cell identity. `ensure` in a delegated helper
registers on the caller's active scope, not on a new function-return boundary.
Cleanup registration during cleanup and nested registration in branches remain
outside the Lua subset. Helpers cannot introduce undeclared host bindings.

## Execution and recovery

Verify the pinned program digest before loading code. Restore only compatible
snapshots from trusted storage. The [backend](../flowmode-backend/src/index.ts)
keeps a request pending across transport loss until an outcome is accepted.
Physical disposal releases compute. Logical cancellation may suspend for cleanup.

Execution pins the compiled program digest in persisted runs. Loading a run with a
different build fails explicitly with `workflow_source_changed`; the user starts a
new run. Unchanged builds retain fresh-instance recovery.

Run package tests and `pnpm -C packages/vite-plugin test` for static admission,
target output, production emission, real file watching, failure/recovery and
transitive source/type dependency invalidation. `pnpm -C apps/yo-workflow execution:test`
exercises the real evaluators, cleanup, restore and changed-build rejection.
