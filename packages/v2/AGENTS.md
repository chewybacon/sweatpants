# V2 Conventions

## Architectural work

Read [the architecture guide](README.md#architectural-direction) first. When
working from a shared context workspace, also read its `PRINCIPLES.md` and
`ARCHITECTURE.md` if available. This checkout is usable on its own.

V2 is pre-release. Within the requested scope, replace APIs, package boundaries
or storage mechanisms when a simpler composition preserves the required
behavior. Surface conflicts with a concrete caller and the guarantee at risk.
Keep proposed APIs distinct from the shipped surface.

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

## Architectural review

- Show the caller, the framework code supplying it and how another framework could use the same operations. Identify any step that still requires privileged engine access.
- Explain what became simpler, what was removed and why any parallel path remains. Distinguish tests of observable guarantees from tests tied to an old implementation.
- For tool or host work, check direct invocation, chat, MCP and programmable consumers where applicable. Identify unsupported cases explicitly.
- Cite recovery and failure evidence. Include what happens after losing an acknowledgement, after cancellation and on reopening when those behaviors are affected.

## Testing

- Write deterministic, in-process [acceptance journeys](acceptance/__tests__/README.md). Put shared simulators and fixtures in `@sweatpan.ts/testing`.
- No unit tests, no mocked clients, no live providers, no subprocess rigs (exception: ScriptC/tsgo compiler tests in test-owned temp dirs).
- Production packages must not depend on `acceptance` or `testing`.
- Verify with unfiltered `pnpm land` (`pnpm v2:land`).
