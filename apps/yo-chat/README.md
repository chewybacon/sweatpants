# Legacy yo-chat

This demo uses [the primitive SQLite host](src/server/local-chat-application.ts)
and local tool workers. For v2, see [yo-chat-v2](../yo-chat-v2/README.md).

## Run

```sh
pnpm --filter @sweatpants/model-provider-pi-ai dev:auth:login
pnpm --filter yo-chat dev
```

Open http://localhost:8000. For a production build, run `pnpm --filter yo-chat build`
then `pnpm --filter yo-chat server` with the same configuration. Keep
`.sweatpants/auth.json` and environment credentials private.

| Setting                           | Purpose                                                 |
| --------------------------------- | ------------------------------------------------------- |
| `DEFAULT_CHAT_MODEL_PROVIDER`     | Provider in the installed Pi model catalog              |
| `DEFAULT_CHAT_MODEL_ID`           | Model id for that provider                              |
| `ALLOWED_CHAT_MODELS_JSON`        | Optional array of allowed `{ provider, id }` selections |
| `UNSAFE_ALLOW_ANY_CHAT_MODEL=yes` | Development override for the allow-list                 |
| `MCP_TOOL_RUNTIME`                | Only `local` is supported                               |
| `AWS_REGION`                      | Region when using a Bedrock model                       |

The app resolves storage through `chatStorageFromEnv` and requires a persistent
SQLite path. The default authority file is
`apps/yo-chat/.data/yo-chat.sqlite.primitive-v2`, with metadata in its `.metadata`
sidecar. Back up both files consistently while the app is stopped. Old
ProgramDriver databases are not migrated into this journal format. Memory and
Postgres authority configurations are rejected by this app entry.

## Tools

`src/server/tool-definitions.ts` contains the single inventory: calculator,
ask-question, book-flight, pick-card, play-ttt and tictactoe. Each tool is authored
once with the public SDK's fluent `createDurableTool` builder. UI plugins use
`makePlugin(tool)` with that same definition. Output schemas are optional; the
builder infers results from generator returns.

The host and `journal-tool-worker.ts` share this inventory. Placement acquires a
Guest; the journal advances it and records accepted outcomes. The host owns native
effect handlers in `src/server/tool-effects.ts`, model requests and SQLite storage.
Parking releases the worker; accepting an answer reconstructs the tool and replays
accepted outcomes. Tests can use the same definitions with in-process placement.

Card draw declares an unsafe retry policy: accepted cards replay unchanged. A
started draw without an accepted outcome stops recovery with `outcome_unknown`.

## Verification

```sh
pnpm --filter yo-chat check
pnpm --filter @sweatpants/acceptance test yo-chat
pnpm --filter yo-chat test:acceptance
```

For Playwright smoke tests run `pnpm --filter yo-chat test:e2e`. Use
`pnpm --filter yo-chat test:e2e:manual:ui` for interactive debugging.

Optional live-provider tests use the selected credential.

```bash
pnpm --filter @sweatpants/model-provider-pi-ai dev:auth:login --provider openai-codex
pnpm --filter yo-chat test:e2e:provider

# One-off provider/model override without changing the saved selection
pnpm --filter yo-chat test:e2e:provider -- --provider opencode --model gpt-5.5
```
