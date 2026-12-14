# `@sweatpan.ts/tools`

Define a durable tool once and run it directly, inside an agent, or over MCP.

## Authoring a tool

`defineTool` declares an ordinary callable effect with a durable generator body.
Parameters use Standard Schema (e.g. Zod). Capabilities are host-implemented effects
(or other authored tools); elicits pause execution for an external participant.

- Use `ctx.call.<key>(input)` and `ctx.ask.<key>(input)` to unwrap the domain value directly.
- Use `ctx.capabilities.<key>(input)` and `ctx.elicit("<key>", input)` when you want the raw `Outcome` to branch on domain failures.
- Use `.named(...)` and `.description(...)` for model/MCP-facing metadata, `.samples()` when the tool needs plain-text or Zod-structured LLM sampling (`ctx.sample`), and `.decides()` when the tool needs durable structured classification (`ctx.decide` for `choice` / `score` / `bool` questions). With `@sweatpan.ts/vite`, browser UIs import the same `defineTool(...)` file directly and server bodies/capabilities are stripped at build time.

```ts
import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool } from "@sweatpan.ts/tools";

const readFile = defineEffect({
  key: "fs/read-file/1",
  context: z.object({ path: z.string() }),
  response: z.string(),
});

const clarify = defineEffect({
  key: "review/clarify/1",
  context: z.object({ question: z.string() }),
  response: z.object({ include: z.boolean() }),
});

export const investigate = defineTool("tools/investigate/1")
  .named("investigate")
  .description("Read a file and confirm whether to include it.")
  .parameters(z.object({ path: z.string() }))
  .capabilities({ readFile })
  .elicits({ clarify })
  .execute(function* (input, ctx) {
    const text = yield* ctx.call.readFile({ path: input.path });
    const reply = yield* ctx.ask.clarify({ question: `Include ${input.path}?` });
    return { path: input.path, text, include: reply.include };
  });
```

Declare a nested tool with `.capabilities({ reserveSeat })` and request it with
`yield* ctx.call.reserveSeat(flight)`. A product host runs the authored body
by default. It gives the child its own journal and routes its questions to
the caller. Discovery does not expose the child as a public entry or grant access.

## Running tools with `createToolHost`

Configure one `ToolHost` with storage and effect handlers, then invoke any tool you pass.
Construction opens nothing and starts no background work.

```ts
import { readFile as readFileAsync } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createRuntime } from "@sweatpan.ts/runtime-effection";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { createToolHost } from "@sweatpan.ts/tools";

const runtime = createRuntime();
const host = createToolHost(runtime, {
  name: "investigations",
  storage: sqliteToolStorage(runtime, () => new DatabaseSync(dbPath)),
  // Optional: supply `sample` for tools that opt into `.samples()`.
  *configure({ effects }) {
    yield* effects.install(readFile, function* ({ path }) {
      const text = yield* runtime.fromPromise(() => readFileAsync(path, "utf8"));
      return { ok: true, value: text };
    });
  },
});
```

### Select durable implementations

`createToolHost`, `createChatApp` and `configureFramework` accept a routing policy.
Omit it for the local authored default. Use `fallback: "none"` to require an
explicit binding for every nested call. You still invoke the root directly.

```ts
const rehearsal = configureFramework({
  database: "rehearsal.sqlite",
  routing: { fallback: "none", revision: "travel/1" },
  simulation: { responders: [chooseSeat] },
  *effects({ effects }) {
    yield* effects.install(reserveSeat, { kind: "owned", revision: "seat/1" });
    yield* effects.install(issueTicket, simulatedIssuer);
  },
});
```

The nearest explicit binding wins. One scope cannot install two choices for
the same declaration. An owned binding with no `placement` runs locally, even
when the default uses a worker. To use a worker for this call only, pass its
`placement` on the binding. The worker receives the program ID and normalized
input. The host keeps the grants and journal. A missing or failed route never
dispatches another implementation. Do not replace a durable call with a
handler: handlers record outcomes, not child progress.

Change the binding revision when its implementation, placement or captured
configuration changes. Change the routing revision when policy changes. For
an authored default worker, supply a routing revision covering that worker.
The host checks this evidence when reopening a child. Restore the original
deployment to resume an incompatible call. An older unversioned child cannot
advance without independent proof of its program and deployment.

### Scoped iteration (`host.drive`)

Use `host.drive(tool, executionId, { input?, mode? })` for local or multi-step driving.
Omit `input` to resume an existing execution; pass `mode: "create-only" | "resume-only"` to enforce admission policy. Nothing opens until the first `next()`.

```ts
function* runInvestigation(executionId: string) {
  const driver = yield* host.drive(investigate, executionId, {
    input: { path: "report.txt" },
  });
  let step = yield* driver.operations.next();
  while (!step.done) {
    if (step.state !== "waiting") {
      return step.stop;
    }
    const [pending] = step.interactions;
    step = yield* driver.operations.next({
      target: pending.target,
      grant: pending.grant,
      outcome: { ok: true, value: { include: true } },
    });
  }
  return step;
}
```

### Stateless commands (`host.operations`)

Protocol adapters (HTTP, MCP) use `host.operations` directly, opening and closing storage per command:

| Operation               | Opens storage | Runs `configure` | Advances execution |
| ----------------------- | ------------- | ---------------- | ------------------ |
| `resolve`               | Yes           | No               | No                 |
| `invoke`                | Yes           | Yes (via `run`)  | Yes                |
| `run`                   | Yes           | Yes              | Yes                |
| `respond`               | Yes           | No               | No                 |
| `read` / `interactions` | Yes           | No               | No                 |

- `invoke(tool, execution, input)` delegates through `resolve` then `run`.
- `run` and `invoke` return the same `InvocationStep` as `driver.operations.next()`: `completed`, `cancelled`, `waiting` (root or owned-child interactions, each with `{ target, key, grant, request }`), or `stopped`. Child waits are discovered through `interactions` after the run's storage closes, so `around({ interactions })` sees them.
- `respond(tool, execution, { target?, grant, outcome })` validates against the declared elicit schema and commits acceptance without advancing; omit `target` for root waits.
- `read(tool, execution)` returns a detached `ToolHostSnapshot` (or `undefined` if never created) without acquiring a Guest or running `configure`.
- `interactions(tool, execution)` discovers pending waits across the root and owned child tree.
- Operational failures throw `InvocationError` with a stable `.code` and a transport-neutral `.kind` (`not-found`, `conflict`, `stale`, `invalid`, `forbidden`, or `usage` for local programming errors that should not reach a wire response).

### Key guarantees

- **Placement ≠ grant ≠ exposure:** Installing a handler in `configure` never grants undeclared capabilities or exposes a tool.
- **Durable grant authority:** A reply requires the exact `ResolutionGrant` of the pending wait. Foreign, forged, or conflicting replies throw `InvocationError`; identical retries return `{ duplicate: true }`.
- **Child routing:** The host installs declared routes at minimum precedence. It calls `configure(context)` in a fresh scope for each session. A bare low-level session does not install routes.
- **No hidden runtime or scheduler:** Callers own their native task, abort signal, and authentication boundary.

## Package entry points

| Entry point                      | Audience & contents                                                                                                                                                                                                                 |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@sweatpan.ts/tools`             | Primary public API: `defineTool`, `createToolHost`, `implementTool`, `InvocationError`, and host/driver types                                                                                                                       |
| `@sweatpan.ts/tools/contract`    | Browser-safe contract split (zero host/session runtime imports): `defineToolContract`, `AuthoredToolContract`, `ToolContract`                                                                                                       |
| `@sweatpan.ts/tools/participant` | Participant plugin & selection helpers: `defineElicitPlugin`, `defineElicitPlugins`, `selectToolSupport`, `createElicitResponder`, `installSelectedElicitHandlers`                                                                  |
| `@sweatpan.ts/tools/internal`    | Framework & protocol assembly: `createToolSession`, `createToolGuest`, `createToolAcquisition`, `admitTool`, `installToolRouting`, `installElicitHandlers`, `projectToolContract`, `collectInvocationTools`, `respondToInteraction` |

For agent and MCP integrations built on this package, see `@sweatpan.ts/agent`,
`@sweatpan.ts/protocol-mcp`, and `apps/yo-chat-v2/README.md`.
