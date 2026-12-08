# `@sweatpan.ts/vite`

Build-time server stripping for single-file Sweatpants tools.

Define each tool once with `defineTool(...)` (including `.capabilities(...)`, `.samples()`, `.result(...)`, and `.execute(...)`) and import that same tool directly in React UIs (`defineToolUI(tool, ...)`) and standalone clients. In browser builds, `@sweatpan.ts/vite` strips server execution bodies, host capabilities, sampling opt-ins, and unreachable server-only helpers and imports, emitting a lightweight browser-safe contract backed by `@sweatpan.ts/tools/contract`. Server and SSR builds keep the full executable tool untouched.

## Setup

```ts
// vite.config.ts
import { sweatpants } from "@sweatpan.ts/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [sweatpants()],
});
```

## Public Surface

- `sweatpants(options?)` — Vite plugin (`enforce: "pre"`). Transforms client environments only (`environment.config.consumer === "client"`).

## Safety Invariants

- **Static `defineTool(...)` chains:** Every `defineTool(...)` call in a client-imported module must form a static chain ending in `.execute(...)`. Incomplete or dynamic chains fail the client build rather than risking leaked server code.
- **No bare side-effect imports:** Client-imported tool modules may not contain bare side-effect imports (`import "./server-init.ts"`).
- **Browser-safe rewrites:** `defineEffect` and `reject` imported from `@sweatpan.ts/agent` or `@sweatpan.ts/tools` are rewritten to `@sweatpan.ts/core`; `defineTool(...)` chains are rewritten to `defineToolContract(...)` from `@sweatpan.ts/tools/contract`, keeping server execution packages out of client bundles.
