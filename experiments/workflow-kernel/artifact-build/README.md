# Build once, recover without compiling

Run from the repository root with the SDK built.

```sh
node experiments/workflow-kernel/artifact-build/test.mjs
node experiments/workflow-kernel/compiled-finally/cleanup-errors-test.mjs
node experiments/workflow-kernel/artifact-build/pull-test.mjs
node experiments/workflow-kernel/artifact-build/authority-test.mjs
node experiments/workflow-kernel/artifact-build/driver-test.mjs
```

## Deliberate limits

Portable validators support strict objects, strings/numbers with bounded common
checks, booleans, null, literals/enums, arrays, unions, optional and nullable.
They do not serialize arbitrary JavaScript callbacks. Zod version and runtime
implementation are pinned. This experimental codec uses Zod internals and needs
explicit revalidation on upgrades.
