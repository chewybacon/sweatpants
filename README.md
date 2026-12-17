# Sweatpants

Sweatpants is a TypeScript library for building agents with durable functions.

Start with the [v2 guide](packages/v2/README.md). Follow a [booking](packages/v2/acceptance/examples/programs/tools.ts)
through [direct invocation, chat, MCP and Lua](packages/v2/acceptance/__tests__/applications/programmable-consumers.acceptance.test.ts),
or run the [chat app](apps/yo-chat-v2/README.md) or [travel playground](apps/yo-workflow-v2/README.md).

## Development

Use the Node version in [mise.toml](mise.toml). From the repository root, run

```sh
pnpm install
pnpm --filter yo-chat-v2 dev
```

Run `pnpm land` for v2 lint, formatting, builds, type checks and acceptance.
Use `pnpm v2:test` for [acceptance journeys](packages/v2/acceptance/__tests__/README.md)
alone. See [workspace scripts](package.json) for repository-wide commands.

## Legacy packages

The `@sweatpants/*` packages power [yo-chat](apps/yo-chat/README.md) and
[yo-workflow](apps/yo-workflow/README.md). See the [legacy tool SDK](packages/agent-sdk/README.md)
and run `pnpm --filter @sweatpants/acceptance test` for [legacy acceptance](acceptance/README.md).

## License

MIT
