# Sandbox sampling through effects

A two-round rock-paper-scissors workflow requests a model move, validates it in pure
code, asks for the player's move, computes the winner, and loops. Both a normal typed
v2 tool body and a Scheme sandbox program use the same module-level effect declaration,
request/result schemas and domain Outcome. The Scheme version captures/restores its
continuation; the native tool version replays accepted effects. Neither reissues an
accepted sample when the journal is reopened.

Run the [scripted provider journey](../../../packages/v2/acceptance/__tests__/applications/sandbox-sampling.acceptance.test.ts)
for deterministic checks. A provider interruption can leave the attempt
occupied. Reopening the journal cannot authorize another sample.

For live model calls, run from the repository root with the Pi proxy configured.
Append `--lua` to select Lua.

```sh
mise exec node@24.22.0 -- node --env-file=apps/yo-chat-v2/.env.local --conditions=development --import tsx experiments/workflow-kernel/sampling/run-live.mjs
```
