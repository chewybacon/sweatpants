# Agent tool authoring

To call a private authored tool, grant the definition to its parent with
`.capabilities({ review: reviewClaim })`. In the parent generator, use
`yield* ctx.capabilities.review(claim)`. The standard recorded-chat binding
runs the direct child on its own journal and installs run effects in its scope.
Only tools in `defineAgent({ tools })` are published to the model. A child’s
pending elicit is discoverable through the chat’s normal interaction stream;
answer its execution and grant, then drive the chat again. The parent does not
forward answers. Use explicit tool routing for custom placement.

Use `defineAgent` to select an inventory for v2 recorded chat. It does not start a server, choose a workspace or install effects.

```ts
const searchFiles = defineEffect({
  key: "workspace.search",
  context: z.object({ pattern: z.string() }),
  response: z.array(z.string()),
});

const rg = defineTool("rg")
  .description("Find matching lines in the workspace.")
  .parameters(searchFiles.context)
  .capabilities({ search: searchFiles })
  .execute(function* (input, ctx) {
    return yield* ctx.capabilities.search(input);
  });

const agent = defineAgent({ tools: [rg] });
```

At definition time the agent projects each tool’s Zod **input** schema to JSON Schema. Duplicate names and conversion failures throw before a model request. Bare entries use the tool ID as the model name. An entry `{ tool, name }` publishes an alias while preserving the tool ID in durable child journals. Empty names, duplicate model names and duplicate tool IDs reject at declaration. Tool results are unchanged: the forwarding generator above returns the effect's `Outcome`. The chat program owns result formatting, history and program identity. Version its ID when changing the inventory or replay-visible behavior.

At run time, supply the existing chat program, runtime, admitted journal and sampling adapter. Bind again for a different run or a reopened journal.

```ts
const chat = agent.bind(runtime, program, {
  journal,
  sampling,
  *installEffects(effects) {
    yield* effects.install(searchFiles, function* ({ pattern }) {
      const lines = yield* runtime.fromPromise((signal) => search(workspace, pattern, signal));
      return { ok: true, value: lines };
    });
  },
});
```

The installer runs in each tool session’s host scope. Installation does not add a model tool. A generator can request only its granted capabilities; the adapter has no filesystem or shell fallback. Recorded chat still owns admission, execution and replay. Replaying an accepted outcome does not run the handler again. Acceptance does not guarantee exactly-once side effects before commit.

For custom evaluators, custom matching, use `createChatToolBinding` directly. See `../acceptance/__tests__/applications/agent-tool-authoring.acceptance.test.ts` for public API examples, including recovery after a committed effect settlement.

## Chat application assembly

`createChatApp(runtime, { id, system, tools, openStore, sampling }, setup)` combines
recorded chat, conversation coordination, AG-UI runs and Web HTTP handlers. It
returns `{ program, handlers, createRun }`. The app ID and thread form a collision-free
conversation key; version the ID when changing replay-visible behavior.

`openStore` acquires storage in each run scope and owns registering its cleanup.
Each mutation resolves `sampling(publishText)` before opening the store. A GET only
reads accepted journals and never resolves provider credentials or acquires a Guest.
Tool return values are passed to the model as strings or direct JSON serialization.

The optional setup defaults to `defaultChatAppSetup`, a no-op. It receives
`{ conversation, sampling, installEffects }`: install domain rules through
`conversation.around(...)` and register tool effect installers with `installEffects`.
Installers run in each tool host scope, including private authored children. Setup
and middleware belong to the run, not a global singleton. Callers own authorization.

`createNodeChatApp({ id, database, model, system, tools }, setup)` from
`@sweatpan.ts/agent/node` selects Effection, SQLite and the Pi catalog. It creates
parent directories, opens a fresh database per executing run, and registers close
on success, failure or cancellation. The model is a `provider/model` slug; the
optional environment override is `OPENAI_BASE_URL`. The portable root does not
import this entry point or its concrete adapters.

### Selecting a run protocol

Both facades default to AG-UI. Pass `createRun` in the config to select a different adapter, independently of the domain setup hook:

```ts
const app = createNodeChatApp({ ...config, createRun: createSummaryRun });
const attempt = app.createRun(thread, null); // inferred return type of createSummaryRun
```

The factory receives `(runtime, { thread, command, execute })`. Constructing a run or subscribing to `events(offset)` must not start execution. Inside `run(signal)`, the adapter owns cancellation, invokes `execute(command, publishText)` in scope, and returns the resulting `ChatView`. It owns its event format, safe error projection and stream closure. HTTP still accepts `ChatCommand` and frames each JSON-serializable event as SSE. The browser client defaults to AG-UI. Pass a matching `decodeEvent` in the config for `useChatSession` or `createHttpChatClient` to use another format. Return `[]` for unrelated frames. A `view` update alone never confirms delivery: emit `confirmed` with the thread ID only when the server confirms the attempt. See `../acceptance/__tests__/applications/chat-run-adapter.acceptance.test.ts` for a complete adapter and both facades in use.

Integration acceptance and the repository gate are run by the assembly owner;
package-local checks alone do not establish durability or browser isolation.
