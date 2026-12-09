# `@sweatpan.ts/vite`

Build-time server stripping for single-file Sweatpants tools.

Define each tool once with `defineTool(...)` (including `.capabilities(...)`, `.samples()`, `.result(...)`, and `.execute(...)`) and import that same tool directly in React UIs (`defineToolUI(tool, ...)`) and standalone clients. In browser builds, `@sweatpan.ts/vite` strips server execution bodies, host capabilities, sampling opt-ins, and unreachable server-only helpers and imports, emitting a lightweight browser-safe contract backed by `@sweatpan.ts/tools/contract`. Server and SSR builds keep the full executable tool untouched.

## Setup

```ts
// vite.config.ts
import { sweatpants } from "@sweatpan.ts/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sweatpants({
      // Optional: published npm packages that export single-file defineTool(...) modules
      // so `vite dev` excludes them from optimizeDeps pre-bundling and strips them too.
      packages: ["@acme/tools"],
    }),
  ],
});
```

## Public Surface

- `sweatpants(options?)` — Vite plugin (`enforce: "pre"`). Transforms client environments only (`environment.config.consumer === "client"`).

## Safety Invariants

- **Static `defineTool(...)` chains:** Every `defineTool(...)` import in a client-imported module must be called directly in a static chain ending in `.execute(...)`. Incomplete chains, dynamic aliases (`const dt = defineTool`), or parse errors in tool modules fail the client build rather than shipping server code.
- **Graph-wide fail-closed client guard:** In client environments, both `stripToolModule` (covering imports, runtime re-exports, and static dynamic `import(...)`) and a Vite `resolveId` guard fail the build if any server-only module (`node:*`, `@sweatpan.ts/agent`, `@sweatpan.ts/tools` root, `@sweatpan.ts/storage-sqlite`, `@sweatpan.ts/execution-worker`, `@sweatpan.ts/providers-pi-ai`, `@sweatpan.ts/protocol-mcp`, `@sweatpan.ts/durable`, `@sweatpan.ts/hosting`, `@sweatpan.ts/execution`, `@sweatpan.ts/runtime-effection`, `@sweatpan.ts/runtime-effect`) remains reachable anywhere in the client graph — including transitive helper imports.
- **Mark-and-sweep dead-code pruning:** Unexported server-only helpers — including mutually recursive helper cycles — are pruned via reachability from exports and non-declaration statements on a single `MagicString`, preserving exact source maps and leading hashbangs / `"use client"` directives.
- **No bare side-effect imports:** Client-imported tool modules may not contain bare side-effect imports (`import "./server-init.ts"`).
- **Published tool packages:** Pass published package names in `sweatpants({ packages: [...] })` so Vite excludes them from dev `optimizeDeps` pre-bundling and strips them in both `vite dev` and `vite build`.
- **Client-stable fields:** After stripping, client bundles retain `id`, `name`, `description`, `context`, `elicits`, and `resultSchema`; `body` is removed and `capabilities` is empty.
- **Browser-safe rewrites:** `defineEffect` and `reject` imported from `@sweatpan.ts/agent` or `@sweatpan.ts/tools` are rewritten to `@sweatpan.ts/core`; `defineTool(...)` chains are rewritten to `defineToolContract(...)` from `@sweatpan.ts/tools/contract`.
