# `@sweatpan.ts/agent`

Assemble durable chat applications over tools defined with `defineTool`.

## Quick start (Node preset)

Bind durable storage once with `configureFramework`, then create a chat app with `createNodeChatApp` (Effection, SQLite, Pi catalog). Construction opens no database and starts no model work.

```ts
import { z } from "zod";
import { defineEffect, defineTool, implementTool } from "@sweatpan.ts/agent";
import { configureFramework, createNodeChatApp } from "@sweatpan.ts/agent/node";

const searchFiles = defineEffect({
  key: "workspace/search/1",
  context: z.object({ pattern: z.string() }),
  response: z.array(z.string()),
});

const rg = defineTool("tools/rg/1")
  .named("rg")
  .description("Find matching lines in the workspace.")
  .parameters(searchFiles.context)
  .capabilities({ search: searchFiles })
  .execute(function* (input, ctx) {
    return yield* ctx.call.search(input);
  });

const framework = configureFramework({
  database: "data/chat.sqlite",
  effects: [
    implementTool(rg, {
      search: ({ pattern }) => searchWorkspace(pattern),
    }),
  ],
});

export const chatApp = createNodeChatApp(framework, {
  id: "assistant/1",
  model: "openai/gpt-4o-mini",
  system: "Help inspect the workspace.",
  tools: [rg],
  maxRounds: 6,
});
```

An owned call to `rg` wraps its returned outcome as success data. To forward
a decline directly, use [`{ result: "outcome" }`](../acceptance/examples/programs/tools.ts)
as the second argument to `.execute`.

The same `framework` can also be passed to `createMcpApp` (`@sweatpan.ts/protocol-mcp`) so direct invocation, agents, and MCP share one SQLite binding and effect setup while keeping independent tool exposure lists.

## Portable chat assembly (`createChatApp`)

`createChatApp(runtime, { id, system, tools, openStore, sampling })` combines
recorded chat, conversation coordination, and Web HTTP handlers. It returns
`{ program, handlers, createRun, close }`. The app ID and thread form a collision-free
conversation key; version the ID when changing replay-visible behavior.

The assembly supports two execution owners without changing tools:

- **Server owner.** `handlers.POST` starts each command in the app's server scope
  before responding. Disconnecting or never reading the response ends only that
  reader; the turn continues (for example, sampling after an accepted tool answer
  and parking at the next question). `close()` is physical shutdown: new requests get
  503, then admitted commands are stopped and joined. No durable cancellation is
  recorded; a later owner reads or continues accepted work. Call it on shutdown or HMR dispose.
- **Caller owner (CLI).** `yield* app.createRun(thread, command).run()` runs one
  command in the caller's scope. Exiting that scope stops advancement and joins its
  cleanup, again without durable cancellation.

`handlers.GET` reads belong to their response: an unread or cancelled body starts no
work, opens no model provider, and acquires no Guest.

- **Capabilities & private children:** Declare private child tools in `.capabilities({ child })` and call `yield* ctx.call.child(input)`. Only tools in `tools: [...]` are published to the model. Set `effects` to one installer or an array (each receives `{ effects }`, matching `configureFramework`).
- **Nested routing:** The Node preset inherits `configureFramework` routing. Standalone `createChatApp` accepts the same `routing` policy. Use `effects.install(child, { kind: "owned", revision })` for a durable choice. See [Select durable implementations](../tools/README.md#select-durable-implementations).
- **Tool sampling (`.samples()`):** Tools that opt into `.samples()` automatically receive private model sampling via `ctx.sample({ prompt, schema? })`, passing `options.responseFormat` natively through `ChatSampling` without leaking nested text into the visible transcript.
- **Tool decisions (`.decides()`):** Tools that opt into `.decides()` receive durable `ctx.decide({ input, question })` classification (`choice`, `score`, or `bool`) when `decide` (on `createChatApp` / `configureFramework`) or `decisionModel` (on `createNodeChatApp`) is configured.
- **Round limits & middleware:** Set `maxRounds` to cap sampling rounds per turn, or pass `samplingMiddleware` / `configureConversation` for custom scoped policy.
- **Node worker placement:** Set `worker: import.meta.resolve("#chat-worker")` (or a `URL`) on `createNodeChatApp`. The worker entry calls `await serveChatWorker({ id, tools })` from `@sweatpan.ts/agent/worker`.
- **AG-UI output:** Pass `projectEvents: toAgUiEvents` (from `@sweatpan.ts/protocol-ag-ui`) to serve AG-UI events directly from `app.handlers`, or wrap `toAgUiEvents(run.events())` in caller-owned runs.

## Package entry points

| Entry point                         | Audience & contents                                                                                                                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@sweatpan.ts/agent`                | Portable app assembly & authoring: `createChatApp`, `implementTool`, plus `defineTool`, `defineToolContract`, `defineEffect`, `reject`                                                                   |
| `@sweatpan.ts/agent/node`           | Node preset: `configureFramework`, `createNodeChatApp`                                                                                                                                                   |
| `@sweatpan.ts/agent/infrastructure` | Shared storage/host setup without chat/model imports: `configureFramework`                                                                                                                               |
| `@sweatpan.ts/agent/worker`         | Node worker guest entry: `serveChatWorker`                                                                                                                                                               |
| `@sweatpan.ts/agent/helpers`        | Optional helpers & middleware: `limitChatRounds`, `createToolSampleHandler`                                                                                                                              |
| `@sweatpan.ts/agent/internal`       | Lower-level recorded-chat assembly: `defineAgent`, `createChatHttpServer`, `defineChatProgram`, `createChatToolBinding`, `createChatExecution`, `createChatConversation`, `createChatRun`, `drainSample` |

## Recorded chat execution (`@sweatpan.ts/agent/internal`)

Use [file chat](../acceptance/examples/file-chat.ts) for a complete
`defineChatProgram` binding. Persist the full `program.id`, including the
protocol suffix. Version the app and its tools when replay behavior changes.
Rebuild connection-bound assemblies when reopening storage.

`createChatExecution` starts a fresh native scope for each run and joins
child cleanup. Configure cooperative budgets separately for root and children.
A run report may omit pending questions. Use `interactions()` for discovery
and filter private data before exposing results.

`answer` checks descendant ownership, the original schema and the exact grant.
It can accept without advancing. A validation error does not rule out an
earlier successful submission. Reconcile against the journal before retrying.

### Returning rejected tool calls to the model

By default, an unknown tool name or invalid tool input stops a recorded chat.
Supply a pure `rejectToolCall` projection to `defineChatProgram` to turn either
case into an application value. The existing `toolResult(value, call)` projection
can format that value as feedback with `isError: true`. Invalid-input rejections
include Standard Schema issues. The original call, including its name and ID,
stays in history. Valid siblings run under their own bindings.

The batch persists each rejection value in an owned child with no capabilities.
A parked sibling can resume after reopen without repeating validation or rejection
formatting. Changing this policy requires a new application program identity.
Duplicate call IDs, schema exceptions, changed stored bindings and failures after
admission still raise errors through their existing paths.

### Retained conversations

`createChatConversation(runtime, options)` exposes scoped `submit`, `respond`,
`continue`, `interactions`, and `read` operations. Install domain validation with
`conversation.around(...)` before invoking `conversation.operations`. The store
owns atomic reservation; submission repairs journal admission on identical retries.
Only completed predecessors permit a successor. Callers own route authorization,
conversation keys, pinned programs, and the storage connection lifetime.

The conversation's `read` uses `program.decode` and declared elicit context schemas to
project accepted history and owned descendant questions. It returns raw tool results
and never acquires a Guest or binds execution. Reads span separate journal snapshots;
they do not promise an atomic snapshot of the whole tree.
