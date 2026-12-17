# Linked workflow on Cloudflare local

A local-only browser assembly of the v2 linked Scheme experiment. This is separate
from v1 yo-workflow and the retired Node chat prototype (now an acceptance fixture).

The build compiles current developer TypeScript through live ScriptC into the
shared Scheme IR. A live model (Luna 6 by default) writes a small Scheme caller
and draft input. A Worker links that caller to the private compiled review workflow.
An Effection runtime hosts it using the existing v2 recovery/checkpoint middleware
and a Durable Object SQLite journal. Approval and cleanup are participant waits;
every answer restores a fresh Wasm machine. Reads do not run a model or Guest.

## Run from the repository root

Use installed Node 24.22.0 and workspace dependencies:

```sh
mise exec node@24.22.0 -- node --conditions=development --import tsx experiments/workflow-kernel/scriptc-scheme/cloudflare/prepare.mjs
mise exec node@24.22.0 -- apps/yo-workflow/node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8788 --config experiments/workflow-kernel/scriptc-scheme/cloudflare/wrangler.jsonc
```

Create an ignored `.dev.vars` beside `wrangler.jsonc`, with `OPENAI_BASE_URL`
(the configured CLI proxy URL ending in `/v1`), `OPENAI_API_KEY`, and
`CHAT_MODEL=gpt-6-luna`. Credentials are server-only. The Responses API request
has no automatic retry. No production deployment or account binding is needed.

Open http://127.0.0.1:8788. Generate a caller, inspect its approval wait, reload,
approve, inspect cleanup, then complete cleanup. Keep the `?run=` URL to revisit
that Durable Object. **New run** selects a fresh object rather than deleting data.

**Advance retained run** resumes a saved program without another model call.
Keep the original build assets. If generation stops before the run is saved,
the provider outcome is unknown. The demo does not retry automatically.
