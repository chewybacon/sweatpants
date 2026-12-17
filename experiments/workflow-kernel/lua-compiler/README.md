# TypeScript → Lua workflow compiler conformance

The [Lua compiler](../../../packages/flowmode-compiler-lua/src/index.ts) lowers
the shared workflow representation to Lua. These tests link a caller and
restore Piccolo checkpoints during approval and cleanup.

## Run

Build the workspace dependencies and Lua Wasm using the existing tools:

```sh
pnpm install --frozen-lockfile
pnpm exec tsc -b
pnpm --filter @sweatpants/flowmode-backend... --workspace-concurrency=1 run build
pnpm -C apps/yo-workflow execution:lua:build
node --import tsx --test experiments/workflow-kernel/lua-compiler/__tests__/*.mjs
```
