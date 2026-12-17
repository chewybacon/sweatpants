# Workflow Scheme emission conformance

The implementation now lives in [flowmode-compiler](../../../packages/flowmode-compiler/README.md). This directory retains reference-evaluator integration evidence.

Run from the repository root:

```sh
pnpm --filter '@sweatpants/flowmode-compiler...' build
node experiments/workflow-kernel/scheme-compiler/__tests__/emit.mjs
node packages/flowmode-runtime-scheme/src/execution/__tests__/no-bytecode.mjs
```

The last command uses the packaged Scheme Execution assets; see the
[runtime build instructions](../../../packages/flowmode-runtime-scheme/README.md#build-and-verification).
