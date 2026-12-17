# yo-workflow

Author, run, and inspect durable workflows. This app was renamed from yo-tisyn;
its deployed Cloudflare worker, D1 databases, signing-secret file, and existing
workers.dev hostname deliberately retain their resource identities.

## Playground and Execution

Playground runs model-authored [Scheme](../../packages/flowmode-runtime-scheme/README.md)
or [Lua](../../packages/flowmode-runtime-lua/README.md) with durable tool replay.
Choose a language before starting a task.

At `/execution`, both languages call the same [confirmation workflow](execution/review-draft.workflow.ts).
The demo records a receipt without sending email. **Restore** inspects the
accepted checkpoint without advancing. Release pending cleanup to finish.
Keep the `?run=` URL to reopen. Changed program digests require a new run.
Scheme exposes lexical environments and cleanup frames. Lua exposes VM frames
and checkpoint state.

```sh
# From the workspace root, build package dependencies first if needed.
pnpm --filter 'yo-workflow^...' build
pnpm --filter '@sweatpants/flowmode-backend...' build
# Uses the Scheme runtime pinned Docker toolchain image (build it via scheme:build if absent).
pnpm --filter yo-workflow execution:build
pnpm --filter yo-workflow execution:test
pnpm --filter yo-workflow execution:dev
```

Vite compiles the workflow for the app. `pnpm --filter yo-workflow execution:compile`
builds standalone artifacts for Node tests.

## Run

From `sweatpants/` (no sibling checkout is needed):

```sh
pnpm install --frozen-lockfile
pnpm --filter 'yo-workflow^...' -r build
pnpm --dir apps/yo-workflow dev
```

Open the local URL reported by the launcher (port 8103 by default). Playground,
Threads, and the walkthrough share the same origin as the Cloudflare chat API.
Use the launcher to initialize D1 and refresh the provider credential before Astro starts.

For the standalone Node API on port 8102, run `pnpm --dir apps/yo-workflow dev:server`.

## Local Cloudflare

```sh
pnpm --dir apps/yo-workflow dev:cloudflare
# Copilot (the same local Cloudflare runtime):
pnpm --dir apps/yo-workflow dev:cloudflare --provider github-copilot --model gpt-6.1-sol
pnpm --dir apps/yo-workflow dev:cloudflare --provider github-copilot --model claude-opus-5.5
# Discover models available with your refreshed credential:
pnpm --dir apps/yo-workflow dev:cloudflare --provider github-copilot --list-models
# Override reasoning and port:
pnpm --dir apps/yo-workflow dev:cloudflare --thinking high --port 8104
# Build the Astro Worker and client assets without deploying:
pnpm --dir apps/yo-workflow build:cloudflare
```

Check `/health` for the active model. Restart to switch.

## Cloudflare deployment

The [public demo](https://yo-tisyn.rauh-ryan.workers.dev) has **no authentication**.
Anyone with the URL can spend the configured OpenCode quota. Keep sensitive
data out of conversations. Deployment uses only the stored OpenCode key.

From `sweatpants/`, after dependency builds:

```sh
pnpm --dir apps/yo-workflow deploy:prepare
pnpm --dir apps/yo-workflow run deploy
```

`deploy:prepare` writes mode-0600 secret files under ignored `.wrangler/`, preserves the production signing secret, and initializes only the production D1 binding. `deploy` builds the Astro Cloudflare output with the production environment and deploys its generated Wrangler config with the secret file. Keep the signing secret stable across deployments.

Keep the Worker environment named `ssr` for SDK browser resolution.

## Checks

```sh
pnpm --dir apps/yo-workflow check
pnpm --dir apps/yo-workflow test --maxWorkers=1 --no-file-parallelism
pnpm --dir apps/yo-workflow build:cloudflare
```
