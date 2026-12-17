# Scoped composition experiment

These examples use the legacy `@sweatpants/standard-durability` packages.
For v2, see [scoped composition](../../packages/v2/standard-durability/README.md).

See [conversation](conversation.ts), [payments](payments.ts), [chat](chat-app.ts),
[tool context](tool-context.ts) and [tool authoring](tool-builder-authoring.ts).
The [Effect adapter](../../packages/standard-durability-effect/src/index.ts)
and [Effection example](effection-example.ts) supply native scopes.

[Wire bindings](api-bindings.ts) validate and encode values. [Journal integration](journal-api.ts) wraps the domain result in an exchange outcome.

Run `pnpm --filter @sweatpants/acceptance test __tests__/standard-durability/`.
