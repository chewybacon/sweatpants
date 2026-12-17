# Sweatpants v2

Start with [tool authoring](tools/README.md), [agent and chat assembly](agent/README.md)
or [programmable environments](codemode/README.md). The [chat app](../../apps/yo-chat-v2/README.md)
and [travel playground](../../apps/yo-workflow-v2/README.md) are runnable consumers.
Use the Node version in [mise.toml](../../mise.toml) and run `pnpm land` from the repository root.

## Architectural direction

Sweatpants should let developers build agents and other frameworks with the same
durable operations. Use existing packages to see how the system works today.
Their boundaries can change as simpler implementations prove the same guarantees.

| Question                  | Current evidence                                                                                                                                                                      | Design direction                                                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How is behavior selected? | [Scoped APIs](standard-durability/README.md#calls-and-ownership) resolve when invoked. [Hosting](hosting/src/program.ts) builds programs with grouped effects.                        | Select an implementation before following its requirements. A baked function should retain the selected behavior across later installations. Each invocation gets fresh execution state and current authorization checks. |
| What does a call own?     | [Tool routing](tools/src/routing.ts) runs nested authored tools as owned children.                                                                                                    | Ordinary delegation can share history. Apply independent ownership when required, preserving child recovery and cleanup.                                                                                                  |
| What do consumers see?    | [One booking](acceptance/examples/programs/tools.ts) runs through [direct, chat, MCP and Lua consumers](acceptance/__tests__/applications/programmable-consumers.acceptance.test.ts). | A tool exposes a computation. Discovery keeps private dependencies private. Check permission for each action.                                                                                                             |
| What does an agent own?   | [Agent assembly](agent/src/define-agent.ts) builds a catalog. [Chat](agent/src/chat-conversation.ts) serializes turns.                                                                | Make the agent a callable durable function. Let conversation policy choose concurrency and lifetime independently.                                                                                                        |

The design column describes goals. There is no general public `environment.bake`
API here. For current tool code, `ctx.call.name(input)` and `ctx.elicit.name(input)`
return outcomes. Use `unwrap` to throw on rejection. A child forwarding its own
domain outcome declares `{ result: "outcome" }`. A plain object with an `ok`
property remains data.

Use the [durable programming model journey](acceptance/__tests__/applications/durable-programming-model.acceptance.test.ts)
to trace submission, independent resolution and later observation. Preserve
accepted progress, logical ownership, cancellation protection, cleanup and
honest uncertainty about external actions. Replaying a recorded grant cannot
authorize a second purchase. See [failure boundaries](FOOTGUNS.md) and
[review guidance](AGENTS.md).

## Package conventions

See [FOOTGUNS.md](./FOOTGUNS.md) for design traps, explicit failure boundaries and
application responsibilities that should remain visible as these packages evolve.

- `src/apis.ts`: scoped API factories and default-driver wiring. Substantial behavior
  stays in focused implementation siblings rather than accumulating in this file.
- `src/middleware.ts`: reusable scoped middleware factories and `install*` policy
  installers. Put public options in `contracts.ts`; export public entry points from
  `index.ts`. Keep substantial shared algorithms in focused implementation siblings.
- `src/contracts.ts`: public capability interfaces, options, results and type aliases.
- `src/types.ts`: internal implementation types shared across local modules.
- `src/index.ts`: explicit public exports and intentional re-exports; no wildcard
  exports, initialization side effects or implementation logic.
- Implementations live in focused sibling files (for example `hosting.ts`,
  `admission.ts`, and `recovery-history.ts`). Behavioral factories may remain with the
  implementation they own. File-local helper types stay with their implementation.
- Every package keeps `src/contracts.ts`, `src/apis.ts`, `src/middleware.ts`, and
  `src/types.ts`, including
  intentional comment-only placeholders where that role is not implemented yet.
  Do not invent declarations to fill a scaffold. `apis.ts` is not a second export
  barrel; `index.ts` remains the explicit package entry point.
- Internal modules import siblings directly, not their own index. Other packages
  use declared package entry points, never internal source paths.
- Public exports carry JSDoc on their defining declaration (including public
  contract methods). Describe observable behavior, ownership, cancellation and
  material failure cases; include an example when it clarifies assembly. Re-export
  from index.ts without duplicating the documentation. Keep README prose for
  package orientation and acceptance evidence. Apply this as APIs are added or changed.
- Public signatures must not leak internal types. Public contracts must not import
  local implementations.
- Higher-level entry points may re-export lower-level public contracts and portable
  helpers. Concrete adapters remain explicit choices; a facade must not load every
  runtime, database or evaluator.

Middleware may be optional or required by a particular assembly. Document that
requirement and installation order on its defining declaration; the assembly installs
it explicitly on the same capability instance its consumers invoke. Core invariants
such as journal authority and cursor validity remain in their owning implementations.
A middleware module has no installation side effects and is not another export barrel.
Package-owned policies belong there; application-specific policies stay in applications.
Instance-bound middleware such as effect-grant admission stays with the capability that
owns its state rather than becoming a second independently constructed policy.

Core owns framework exchange declarations (defineEffect); hosting owns scoped effect
installation, grants and delivery. Core imports no runtime, journal or storage implementation.
Testing owns protocol peers and fixtures, not production authoring.

Unsuffixed capability packages own portable contracts and helpers. Implementation
suffixes identify native runtimes, platforms, languages and storage backends.
Codemode owns code authoring/orchestration. Execution owns generic Guest and
checkpoint contracts; codemode-runtime exposes source/diagnostic validation contracts
and re-exports the existing execution types. Codemode supplies scoped authoring
guidance and a portable facade; codemode-runtime-lua supplies the Lua evaluator and
compile-only validation. See [Codemode](./codemode/README.md) for language support and the distinction
between implemented entry points and proposed compiler interfaces.

`@standard-durability/*` owns portable authoring and scoped composition.
`@sweatpan.ts/*` owns framework capabilities and adapters.
`@sweatpan.tsx/*` owns React integrations.

## Stream-first APIs

For progress-producing operations, expose a stream first and implement callback
conveniences by draining that stream. This is the default authoring convention.
A stream can advance work on each pull; it need not be a broadcast or require a
background task. Single-result operations remain operations.

Start with the [runtime stream authoring guide](./runtime/README.md#pull-driven-streams).
`Stream` and `Subscription` define consumption, `createPullStream` handles one-owner
pull lifetimes, and `createStreamApi` adds scoped subscription policy. Signals and
channels supply broadcast sources. None supplies durable acceptance.
The [chat loop](./chat/README.md#guest-chat-loop) demonstrates domain work inside a
Guest, with `runChat` as a callback-compatible wrapper over `streamChat`.

## Wiring

The root pnpm workspace discovers `packages/v2/*`. Every package has build, check,
lint and formatting-check scripts; root recursive commands include them.
Development exports resolve source; production exports resolve built ESM and
TypeScript declarations. Check each package manifest for available subpaths.
The shared TypeScript configuration reuses repository build infrastructure.

Run `pnpm v2:build` to build the packages and both reference apps.
Any dependency on an existing `@sweatpants/*` implementation must be deliberate and
documented. Browser, server and build-time dependencies must remain separate.
Storage adapters implement specific capabilities; backend names do not promise
interchangeable persistence guarantees.

Some packages remain placeholders. Check the relevant implementation and journeys.
Port acceptance evidence alongside behavior, preserving both iterator replay and
checkpointable codemode recovery. Existing deployment implementations remain
reference material in Git history.

## Root commands

- `pnpm v2:land`: v2 lint, formatting, builds, type checks and acceptance tests.
- `pnpm land`: alias for `v2:land` during reconstruction.
- `pnpm v2:lint`: lint v2 packages and both reference apps.
- `pnpm v2:format` / `pnpm v2:format:check`: format or check v2 packages and both reference apps.
- `pnpm v2:check`: type-check v2 packages and both reference apps.
- `pnpm v2:build`: build v2 packages and both reference apps.
- `pnpm v2:test` / `pnpm v2:test:watch`: run or watch v2 acceptance journeys.

The focused gate does not run legacy package checks or live deployment tests.

## Acceptance testing

`@sweatpan.ts/acceptance` is the primary v2 test suite. It consumes public APIs and
uses protocol-simulated, in-process test rigs from `@sweatpan.ts/testing`.
There are no v2 unit tests. See [AGENTS.md](./AGENTS.md) and the
[acceptance journey conventions](./acceptance/__tests__/README.md).

The runtime acceptance journeys run identical portable workflows under Effect and
Effection using an in-process scripted protocol peer. Native imports are confined
to stack assembly; compile-time fixtures verify Computation mappings, retained
native requirements and rejection of cross-runtime work. These tests cover local
execution and cleanup, not durable persistence or real process-loss recovery.

Root `pnpm land` runs this suite under its own coverage identity
(`test:acceptance:v2`); the legacy coverage baseline remains separate.

## Public vs internal layers

Keep the documented end-user surface small:

- **Product / authoring packages:** `@sweatpan.ts/core`, `@sweatpan.ts/tools` (and `./contract`), `@sweatpan.ts/agent` (and `./node`, `./infrastructure`, `./worker`), `@sweatpan.ts/protocol-mcp`, `@sweatpan.ts/protocol-ag-ui`, `@sweatpan.ts/storage-sqlite/node`, `@sweatpan.tsx/chat`.
- **Kernel / internal plumbing packages (and `./internal` subpaths):** `@sweatpan.ts/durable`, `@sweatpan.ts/hosting`, `@sweatpan.ts/execution`, `@sweatpan.ts/runtime`, `@sweatpan.ts/chat`, `@sweatpan.ts/chat-client`, `@sweatpan.ts/durable-streams`, `@sweatpan.ts/connection`, `@sweatpan.ts/providers*`, `@sweatpan.ts/codemode*`, and `*/internal` subpaths. These power the product layer and are tested in `acceptance/`, not promoted as user-facing helpers.

## Package inventory

| Directory                               | Package                                              |
| --------------------------------------- | ---------------------------------------------------- |
| `core`                                  | `@sweatpan.ts/core`                                  |
| `runtime`                               | `@sweatpan.ts/runtime`                               |
| `runtime-effection`                     | `@sweatpan.ts/runtime-effection`                     |
| `runtime-effect`                        | `@sweatpan.ts/runtime-effect`                        |
| `connection`                            | `@sweatpan.ts/connection`                            |
| `execution`                             | `@sweatpan.ts/execution`                             |
| `execution-in-process`                  | `@sweatpan.ts/execution-in-process`                  |
| `execution-worker`                      | `@sweatpan.ts/execution-worker`                      |
| `execution-cloudflare`                  | `@sweatpan.ts/execution-cloudflare`                  |
| `execution-agentcore`                   | `@sweatpan.ts/execution-agentcore`                   |
| `durable`                               | `@sweatpan.ts/durable`                               |
| `tool-build`                            | `@sweatpan.ts/tool-build`                            |
| `tools`                                 | `@sweatpan.ts/tools`                                 |
| `agent`                                 | `@sweatpan.ts/agent`                                 |
| `chat`                                  | `@sweatpan.ts/chat`                                  |
| `chat-client`                           | `@sweatpan.ts/chat-client`                           |
| `codemode`                              | `@sweatpan.ts/codemode`                              |
| `codemode-runtime`                      | `@sweatpan.ts/codemode-runtime`                      |
| `codemode-runtime-lua`                  | `@sweatpan.ts/codemode-runtime-lua`                  |
| `codemode-runtime-scheme`               | `@sweatpan.ts/codemode-runtime-scheme`               |
| `codemode-compiler`                     | `@sweatpan.ts/codemode-compiler`                     |
| `codemode-compiler-frontend-typescript` | `@sweatpan.ts/codemode-compiler-frontend-typescript` |
| `codemode-compiler-lua`                 | `@sweatpan.ts/codemode-compiler-lua`                 |
| `codemode-compiler-scheme`              | `@sweatpan.ts/codemode-compiler-scheme`              |
| `hosting`                               | `@sweatpan.ts/hosting`                               |
| `hosting-cloudflare`                    | `@sweatpan.ts/hosting-cloudflare`                    |
| `deployment`                            | `@sweatpan.ts/deployment`                            |
| `deployment-cloudflare`                 | `@sweatpan.ts/deployment-cloudflare`                 |
| `deployment-agentcore`                  | `@sweatpan.ts/deployment-agentcore`                  |
| `deployment-lambda`                     | `@sweatpan.ts/deployment-lambda`                     |
| `protocol-ag-ui`                        | `@sweatpan.ts/protocol-ag-ui`                        |
| `durable-streams`                       | `@sweatpan.ts/durable-streams`                       |
| `protocol-mcp`                          | `@sweatpan.ts/protocol-mcp`                          |
| `storage`                               | `@sweatpan.ts/storage`                               |
| `storage-memory`                        | `@sweatpan.ts/storage-memory`                        |
| `storage-sqlite`                        | `@sweatpan.ts/storage-sqlite`                        |
| `storage-postgres`                      | `@sweatpan.ts/storage-postgres`                      |
| `storage-cloudflare`                    | `@sweatpan.ts/storage-cloudflare`                    |
| `storage-redis`                         | `@sweatpan.ts/storage-redis`                         |
| `history`                               | `@sweatpan.ts/history`                               |
| `providers`                             | `@sweatpan.ts/providers`                             |
| `providers-pi-ai`                       | `@sweatpan.ts/providers-pi-ai`                       |
| `workspace`                             | `@sweatpan.ts/workspace`                             |
| `workspace-local`                       | `@sweatpan.ts/workspace-local`                       |
| `workspace-lambda`                      | `@sweatpan.ts/workspace-lambda`                      |
| `rendering`                             | `@sweatpan.ts/rendering`                             |
| `testing`                               | `@sweatpan.ts/testing`                               |
| `vite`                                  | `@sweatpan.ts/vite`                                  |
| `standard-durability`                   | `@standard-durability/core`                          |
| `standard-durability-effection`         | `@standard-durability/effection`                     |
| `standard-durability-effect`            | `@standard-durability/effect`                        |
| `react-chat`                            | `@sweatpan.tsx/chat`                                 |
| `react-rendering`                       | `@sweatpan.tsx/rendering`                            |
| `acceptance`                            | `@sweatpan.ts/acceptance`                            |
