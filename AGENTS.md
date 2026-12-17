# Agent Instructions

## Choose the right workspace

For v2 work, start with [the v2 guide](packages/v2/README.md) and
[v2 instructions](packages/v2/AGENTS.md). They also apply when tracing a v2
application into the framework. Check local instructions in the app itself.
The root README also covers the legacy `@sweatpants/*` packages.

## How we iterate

- Cover public APIs and authoring flows with acceptance journeys. No unit tests.
- V2 uses `packages/v2/acceptance/` and `pnpm --filter @sweatpan.ts/acceptance test <file>`.
- Legacy work uses `acceptance/` and `pnpm --filter @sweatpants/acceptance test <file>`.
- Run unfiltered `pnpm land` from repo root before finishing. This checks v2 only. Run the relevant legacy checks for legacy changes. Report failures accurately.
- Never commit, push, or open a PR unless explicitly asked.

## How code should look

- Always use braces on control-flow bodies (`if (ok) { return value; }`).
- Parenthesize `yield*` inside larger expressions: `(yield* op()) || fallback`.
- Naming:
  - `define*` — immutable module-level declaration, no state.
  - `create*` — stateful runtime instance with its own lifetime.
  - `install*` — scoped binding that ends when the scope exits.
  - `use*` — reads a scoped capability inside an Operation.
