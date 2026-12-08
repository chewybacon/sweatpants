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

- **Static `defineTool(...)` chains:** Every `defineTool(...)` import in a client-imported module must be called directly in a static chain ending in `.execute(...)`. Incomplete chains, dynamic aliases (`const dt = defineTool`), or parse errors in tool modules fail the client build rather than shipping server code.
- **Fail-closed post-condition:** After stripping, if any runtime import from `@sweatpan.ts/tools`, `@sweatpan.ts/agent`, `node:*`, or server runtime packages remains referenced (for example an exported `implementTool(...)` in the same file), the client build fails with a clear error.
- **No bare side-effect imports:** Client-imported tool modules may not contain bare side-effect imports (`import "./server-init.ts"`).
- **Published tool packages supported:** Stripping also runs on single-file `defineTool(...)` modules inside `node_modules` (non-tool modules bail out before parsing).
- **Client-stable fields:** After stripping, client bundles retain `id`, `name`, `description`, `context`, `elicits`, and `resultSchema`; `body` is removed and `capabilities` is empty.
- **Browser-safe rewrites:** `defineEffect` and `reject` imported from `@sweatpan.ts/agent` or `@sweatpan.ts/tools` are rewritten to `@sweatpan.ts/core`; `defineTool(...)` chains are rewritten to `defineToolContract(...)` from `@sweatpan.ts/tools/contract`, keeping server execution packages out of client bundles.
