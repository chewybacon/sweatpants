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

A function is an effect with a default body. Installation replaces that body.
Middleware wraps it and may add requirements or change execution strategy.
Recover the selected implementations and decorator order from trusted records.
Acquire fresh resources on restart.

Today there is no public `environment.bake`. See the
[recovery journey](acceptance/__tests__/applications/durable-programming-model.acceptance.test.ts),
[failure boundaries](FOOTGUNS.md) and [review guidance](AGENTS.md).

## Package conventions

- Follow the [package layout](AGENTS.md#how-code-should-look). Keep unused
  `contracts.ts`, `apis.ts`, `middleware.ts` and `types.ts` as comment-only files.
- Import siblings directly and other packages through declared entry points.
  Keep barrels free of wildcard exports, logic and initialization.
- Document ownership, cancellation and failures on public declarations.
  Keep internal types out of signatures and implementations out of contracts.
- Document required middleware and installation order. Install it on the
  instance consumers call. Keep stateful policy with its owner.
- Keep browser, server and build dependencies separate. Load adapters explicitly.
  Document any dependency on legacy `@sweatpants/*` implementations.

## Stream-first APIs

Use [pull streams](runtime/README.md#pull-driven-streams) for progress and
plain operations for single results. The [chat loop](chat/README.md#guest-chat-loop)
shows how to offer a callback wrapper over a stream.

## Wiring

Development exports resolve source. Production exports resolve built ESM and
declarations. Check the package manifest for subpaths and the adapter for
storage guarantees.

Package names use `@sweatpan.ts/*` for framework packages,
`@standard-durability/*` for portable composition and its adapters, and
`@sweatpan.tsx/*` for React. Start with the authoring packages linked above.
Keep `./internal` imports out of applications.

## Root commands

- `pnpm land` runs v2 lint, formatting, builds, type checks and acceptance tests.
  Legacy packages and live deployment checks run separately.
- `pnpm v2:test` runs the [acceptance journeys](acceptance/__tests__/README.md).
- See [package scripts](../../package.json) for individual checks and watch mode.
