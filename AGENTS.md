# Agent Instructions

## How we iterate

- No unit tests. Cover public APIs and authoring flows with acceptance tests under `acceptance/`.
- Use filtered test runs while working (`pnpm --filter @sweatpants/acceptance test <file>`).
- Run unfiltered `pnpm land` from repo root before finishing. Report failures accurately.
- Never commit, push, or open a PR unless explicitly asked.

## How code should look

- Always use braces on control-flow bodies (`if (ok) { return value; }`).
- Parenthesize `yield*` inside larger expressions: `(yield* op()) || fallback`.
- Naming:
  - `define*` — immutable module-level declaration, no state.
  - `create*` — stateful runtime instance with its own lifetime.
  - `install*` — scoped binding that ends when the scope exits.
  - `use*` — reads a scoped capability inside an Operation.
