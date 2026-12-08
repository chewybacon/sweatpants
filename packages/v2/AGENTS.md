# V2 Conventions

## How we iterate

- Start from a concrete consumer in an acceptance journey; keep app policy local.
- Extract a framework boundary only when a consumer exposes repeated wiring or a missing guarantee. Route the consumer through it and delete the old path.
- Check [FOOTGUNS.md](./FOOTGUNS.md) before adding framework scope; do not turn author responsibilities into framework guarantees or defend against trusted in-process caller self-owns.
- Keep the documented public surface as small as possible: root barrels (`index.ts`) export only end-user product primitives; put low-level assembly, codecs, guards, and test-only hooks on `./internal` (or a dedicated subpath like `./contract`, `./wire`, `./client`, `./participant`) without duplicating them onto `.`.

## How code should look

- Package layout: contracts in `contracts.ts` (or `contracts/<audience>.ts` for multi-audience packages like `tools`), internal types in `types.ts`, scoped APIs in `apis.ts`, reusable middleware in `middleware.ts`, explicit exports in `index.ts`.
- Prefer scoped middleware or direct decoration over flags and hook registries; keep resource lifetimes explicit (see [runtime/COMPOSITION.md](./runtime/COMPOSITION.md)). Core correctness must not depend on an optional middleware.
- Stream-first for operations that emit progress before a result; layer drain/collect helpers on top. Keep single-result ops plain. Never yield native host ops from guest streams.
- Keep external reader lifetimes independent of execution ownership.

## Testing

- In-process, deterministic acceptance tests under `acceptance/__tests__/*.acceptance.test.ts`; put shared simulators and fixtures in `@sweatpan.ts/testing`.
- No unit tests, no mocked clients, no live providers, no subprocess rigs (exception: ScriptC/tsgo compiler tests in test-owned temp dirs).
- Production packages must not depend on `acceptance` or `testing`.
- Verify with unfiltered `pnpm land` (`pnpm v2:land`).
