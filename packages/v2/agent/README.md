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

At definition time the agent projects each tool’s Zod **input** schema to JSON Schema. Duplicate names and conversion failures throw before a model request. Use `.named(name)` on a tool declaration to publish a model alias without changing its durable ID. The default model name is the tool ID. Empty names, duplicate model names and duplicate tool IDs reject at declaration. Tool results are unchanged: the forwarding generator above returns the effect's `Outcome`. The chat program owns result formatting, history and program identity. Version its ID when changing the inventory or replay-visible behavior.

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

`createChatApp(runtime, { id, system, tools, openStore, sampling })` combines
recorded chat, conversation coordination, AG-UI runs and Web HTTP handlers. It
returns `{ program, handlers, createRun, close }`. The app ID and thread form a collision-free
conversation key; version the ID when changing replay-visible behavior.

The assembly chooses who owns advancement; tools and the agent are unchanged:

- **Server owner.** `handlers.POST` starts each command in the app's server scope
  before responding. Disconnecting or never reading the response ends only that
  reader; the turn continues, for example sampling after an accepted tool answer
  and parking at the next question. `close()` is physical shutdown: new requests get
  503, then admitted commands are stopped and joined. No durable cancellation is
  recorded; a later owner reads or continues the accepted work. Call it when the
  server process or module (for example on HMR dispose) is replaced.
- **Caller owner (CLI).** `yield* app.createRun(thread, command).run()` runs one
  command in the caller's scope. Exiting that scope stops advancement and joins its
  cleanup, again without durable cancellation.

`handlers.GET` reads belong to their response: an unread or cancelled body starts no
work. There is no restart scheduler; uncertain provider attempts stay occupied.

`openStore` acquires storage in each run scope and owns registering its cleanup.
Each mutation resolves `sampling()` before opening the store. The host attaches transcript observation to the root sample invocation, using its journal request identity. Provider response IDs are metadata. Nested tool samples do not publish into the conversation. A GET only
reads accepted journals and never resolves provider credentials or acquires a Guest.
Tool return values are passed to the model as strings or direct JSON serialization.

Set `effects` to one installer or an array. Each receives `{ effects }`
in the tool host scope, including for private children. Tools that opt into `.samples()`
automatically receive private model sampling via `ctx.sample({ prompt, schema? })`.
Set `maxRounds` to cap sampling rounds per turn. Use `configureConversation` to install
run-scoped conversation middleware. Callers own authorization.

`createNodeChatApp(configureFramework({ database }), { id, model, system, tools })` from
`@sweatpan.ts/agent/node` selects Effection, SQLite and the Pi catalog. It creates
parent directories, opens a fresh database per executing run, and registers close
on success, failure or cancellation. The model is a `provider/model` slug; the
optional environment override is `OPENAI_BASE_URL`. The portable root does not
import this entry point or its concrete adapters.

### Node worker placement

Set `worker` on the Node preset to a trusted Node-loadable entry URL. The entry calls `await serveChatWorker({ id, tools })` from `@sweatpan.ts/agent/worker` with the same versioned app and inventory. Ship that entry and its imports with the server. Each guest acquisition opens one Node worker thread; root and child workers do not call one another. Parking releases compute. A later command recovers from SQLite in fresh workers. Reads do not acquire workers. Provider access, journal writes, command lifetime and grant checks stay on the host.

Worker tools can elicit or request declared host effects. Closure-based `ctx.record` and `ctx.await` require local placement. Workers execute trusted application modules, not sandboxed code. There is no worker pool or detached attempt scheduler.

### Serving AG-UI output

App runs always emit native chat events. For an AG-UI consumer, adapt only the output stream:

```ts
const run = app.createRun(thread, command);
const events = toAgUiEvents(run.events());
```

The run owner still calls `run.run()`. Pass `projectEvents: toAgUiEvents` to `createChatApp` / `createNodeChatApp` to serve AG-UI directly from `app.handlers`. Existing app handlers and the default chat client stay native.

Integration acceptance and the repository gate are run by the assembly owner;
package-local checks alone do not establish durability or browser isolation.

## Package entry points

| Entry point                         | Audience & contents                                                                                                                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@sweatpan.ts/agent`                | Portable app assembly & authoring: `createChatApp`, `implementTool`, plus `defineTool`, `defineToolContract`, `defineEffect`, `reject`                                                                   |
| `@sweatpan.ts/agent/node`           | Node preset: `configureFramework`, `createNodeChatApp`                                                                                                                                                   |
| `@sweatpan.ts/agent/infrastructure` | Shared storage/host setup without chat/model imports: `configureFramework`                                                                                                                               |
| `@sweatpan.ts/agent/worker`         | Node worker guest entry: `serveChatWorker`                                                                                                                                                               |
| `@sweatpan.ts/agent/helpers`        | Optional middleware helpers: `limitChatRounds`                                                                                                                                                           |
| `@sweatpan.ts/agent/internal`       | Lower-level recorded-chat assembly: `defineAgent`, `createChatHttpServer`, `defineChatProgram`, `createChatToolBinding`, `createChatExecution`, `createChatConversation`, `createChatRun`, `drainSample` |

## Recorded chat execution (`@sweatpan.ts/agent/internal`)

These lower-level assembly exports live on `@sweatpan.ts/agent/internal` beneath `createChatApp`.
They moved from the retired `@sweatpan.ts/chat-host` package. The retained
conversation store contract (`ChatConversationStore`) lives in `@sweatpan.ts/chat`
so storage adapters can implement it without depending on the agent.

### Recorded chat programs

`defineChatProgram` supplies the ordinary recorded sampling/tool-batch protocol so an
application can declare its history and formatting policies without writing effects,
nested transport Outcomes or positional call/result correlation:

```ts
const program = defineChatProgram({
  id: "file-chat-v2",
  history(admitted) {
    return [{ role: "user", content: chatInput.parse(admitted).prompt }];
  },
  toolResult(value) {
    return { content: z.string().parse(value), isError: false };
  },
  result(completed) {
    return completed.response.message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
  },
});

// Persist program.id when creating/admitting the journal.
const chat = program.bind(runtime, { journal, tools, sampling, recovery, matches });
const report = yield * chat.run();
```

The complete [file-chat application](../acceptance/examples/file-chat.ts) uses this
surface. Its one-question, ten-question and asymmetric body/cleanup journeys all use
the same declaration and binding recipe.

Declaration is immutable and starts no work. `program.id` includes the framework
protocol suffix `/recorded-chat/v2`; it is the identity to persist, not just the
application ID passed to the factory. The sampling and tool effects derive their IDs
from that full identity. Changing application projections, catalog meaning or other
replay behavior requires a new application ID. Future framework protocol changes need
a new protocol revision. This does not migrate earlier custom chat journals.

Binding delegates to `createChatExecution`. It installs sampling on the same effect
grant used by the generated Guest, records the complete accepted sampling outcome,
and sends model tool calls through owned sibling execution. It verifies result count,
formats each tool value with `toolResult(value, call)`, assigns the original call ID,
and leaves final result-set checks to the existing chat loop. It does not implement a
second loop or a scheduler. Tool formatting may explicitly return `isError: true`;
delivery exceptions do not become fabricated model tool results.

Fresh Guest acquisition requires admission and passes its persisted input to `history`.
The callbacks are synchronous, pure application projections: do not load mutable client
state, perform side effects or depend on changing provider policy inside them. Tool
formatting and final projection can run again during replay. Already-accepted work is
not rolled back when a projection throws. Return the whole `completed` value to retain
`ChatLoopResult` instead of a text response; its inferred result type is retained by
the bound execution and journal.

The sampling effect stores only `round`, `historyLength` and `historyHash`.
The SHA-256 digest covers a deterministic encoding of the tool catalog and ordered
conversation, preserving UTF-16 code units, signed zero and optional fields.
Initial messages come from admitted input, assistant messages from accepted sampling
outcomes, and tool messages from accepted batch outcomes through the pinned
`toolResult` projection. Message content is reconstructed from those records instead
of being repeated in every sampling request.

Each connection-bound chat binding owns a private cache over an accepted journal prefix. The first
fresh sampling delivery rebuilds it through bounded history queries; subsequent
samples read only newly accepted entries. Shared `readAcceptedHistoryPage` paging
verifies sequence/receipt anchors. One protocol decoder supplies typed sample and
batch entries using the same decoders as effect admission. The cache verifies the
conversation digest before claiming an unsafe attempt, and binds the detached
provider request to that exact pending request. Reconstruction failures reset the
cache and leave provider delivery unclaimed; actual provider exceptions retain the
existing uncertainty fence. Reopening creates a fresh cache. Recovery still validates compact
requests and consumes retained outcomes without dispatching accepted model calls.
Changed instructions, catalog or tool formatting diverge during replay. This
protocol revision intentionally does not read recorded-chat/v1 journals.

`chat.history()` reconstructs the accepted conversation without acquiring a Guest,
advancing execution or invoking tools or sampling. Serialize it with `run()` on the
same binding. Applications can use compact completion projections and query this
history for transient presentation or continuation. The cache resets after a failed
or cancelled reconstruction, allowing the same binding to retry safely.

`program.decode({ request, outcome })` decodes one of this program's journal
requests for readers that traverse accepted history or pending requests themselves,
such as presentation. Samples report `pending`, `accepted` (with the sample) or
`denied`; tool batches report their model calls in child order. Other effects return
`undefined`. It is pure and applies no disclosure policy.

`chat.latestSample()` reads backward from the accepted frontier and returns the newest
accepted model sample with its round, sequence and receipt. Denied samples are
skipped. Use it when application policy needs to verify what the model was offered
or produced; the stored request and outcome envelopes stay private.

For conversations spanning journals, optional binding `historySource.read(admitted)`
resolves immutable messages that precede the pure `history(admitted)` projection. The application owns references, predecessor validation and retention;
the framework fingerprints the resulting history normally. Source reads may yield
storage operations and must not invoke provider/tool effects. Changing inherited
content is replay divergence. This capability does not automatically remove history
from application admissions or result projections; choose compact references and
completion values in the owning assembly.

Sampling remains the existing typed `ChatSampling` capability. The internal schemas
check local envelopes: round/conversation boundary, nonempty model identity and assistant content
array, batch identities and result arrays. They are not a complete provider message,
media, JSON or security validator. The sampling adapter must decode external input
and honor its typed contract. A malformed success envelope fails before journal
acceptance and leaves uncertain delivery occupied. An expected sampling denial is
accepted as data; the current chat loop then throws its diagnostic. Reopen replays
that denial without another provider call. Neither behavior introduces a durable
failed-terminal state.

Optional `bind` configuration receives the root Host for existing continuation/retry
policies. Child policies belong to the tool bindings. This protocol drains `streamChat`
through `runChat` without recording separate progress effects. For a custom recorded
progress or sampling/batch protocol, use the lower-level binding below and a distinct
program identity. There is no hidden UI stream or client-session lifetime.

### Custom execution bindings

`createChatExecution(runtime, options)` binds one open root journal, its pinned
Guest program and one tool catalog. It exposes independent `run`, `answer` and
`interactions` operations. It constructs no task or Guest until invoked. The
portable chat loop remains in `@sweatpan.ts/chat`; importing that package does not
import this server assembly.

```ts
const approval = createChatToolBinding(runtime, approvalTool, {
  definition: approvalModelMetadata,
  recovery: makeRecovery,
  matches: equalRequests,
  *configure({ host, effects }) {
    // Install this tool's native capability handlers and optional policies.
    yield* effects.install(inspect, inspectHandler);
    yield* host.around(continuationPolicy());
  },
});

const execution = createChatExecution(runtime, {
  name: "chat",
  program: pinnedProgram,
  journal,
  effects: { sample, batch, progress },
  tools: [approval],
  recovery: makeRecovery,
  matches: equalRequests,
  acquire: acquireChatProgram,
  batch: {
    effect: batch.id,
    calls: decodeBatchCalls,
    outcome: projectBatchResult,
  },
  configure: installChatHandlers,
});

const report = yield * execution.run();
const questions = yield * execution.interactions();
const question = yield * questions.next();
// A separate authorized invocation may submit an authored success or failure.
const receipt = yield * execution.answer(target, { ok: true, value: answer });
```

The root program's `acquire(grant, definitions)` receives the exact effect grant used
by the root Host and model metadata from the bound catalog. It authors the Guest using
`streamChat`/`runChat` and domain effects. Native provider/sampling implementations are
installed through `configure`; they must not be yielded directly by the Guest. The
assembly does not invent schemas, effect IDs, a journal protocol or a new chat loop.
Its generic root result preserves the pinned program's existing result shape.

`batch.calls` decodes the program's pending batch into model names and raw inputs.
The assembly resolves all names and validates all new inputs before creating children.
Each tool's original context schema supplies normalized input; reopen uses persisted
input without reapplying transforms. The sibling projection returns results in call
order through the supplied pure `batch.outcome`. The Guest remains responsible for
correlating these results to model call IDs through the existing chat batch contract.
Validation is not a transaction over external effects or a guarantee that concurrent
first submissions run schema code exactly once.

The tool binding captures normalized input and result inference before heterogeneous
catalog storage. It delegates to `createToolSession` for fresh effect capabilities, acquisition, recovery
and Hosting for each child run. It installs grant admission, per-run Guest retention and default
participant routing. `configure` receives the same host, effects, typed acquisition and recovery instances; policy can wrap them
using their existing middleware APIs. It is trusted assembly code and can deliberately
short-circuit middleware. Required wiring is not an optional installation left to callers.

### Ownership and placement

Each `run` executes inside a fresh native child scope, advances sibling tools using
structured concurrency and joins cleanup before returning. Root and child continuations
must be configured separately if both need budgets. Budgets are cooperative; no timeout,
hard isolation, retry, scheduling or durable cancellation is implied. A returned child
report is a scheduling summary, not a complete inventory of questions.

`recovery` is an explicit generic factory taking program, request equality and Guest
acquisition. It can wrap `createRecovery` with the application's existing local or
worker placement. It must preserve those supplied semantics and own acquired resources.
These assembly modules import no concrete runtime, database, codec or testing helper. The migrated
acceptance consumer retains its serialized Guest placement rather than switching to
direct execution.

Construction is pure and connection-bound, rather than scoped: middleware is installed
inside each run's scope. Rebuild the binding after closing/reopening storage. `run`,
`answer` and discovery check the configured root program. A factory is trusted local
wiring, not an authorization credential or an admission operation. The caller supplies
compatible executable code and replay-stable input. If the application requires root
admission, verify admission and use its persisted input before acquisition; the assembly
also supports existing programs without an admission record.

Tool IDs are persisted program identities. Version them when their authored semantics
change; a model-facing name may differ. Keep the catalog, declarations and supplied
program recipe stable for the lifetime of this binding. A string identity check cannot
prove executable compatibility. This first catalog accepts one model name per program.

### Answers and discovery

`answer` verifies persisted descendant ownership under this root, resolves the stored
program and exact request, then validates the original elicitation response contract.
It does not acquire a Guest, enumerate the frontier or recreate result projections.
Journal ingress rechecks the grant after validation. Duplicate/conflicting answers
retain the journal's existing behavior, including after terminal settlement.

`ChatAnswerValidationError` identifies failure before this invocation submitted to
journal answer ingress; its `cause` retains the original error. It does not establish
that an earlier invocation or another writer never accepted the grant. Other exceptions
remain unclassified. The application owns public error projection and whether a client
may correct an answer. An answer receipt does not imply any later drive succeeded.

`interactions()` produces a fresh read-only pull stream over the same catalog. Its
subscription belongs to the acquiring native scope and cannot escape that scope.
It discovers registered body and cleanup questions without running code. Entries retain
local scope/cancellation facts and raw declarations; filter visibility and encode them
before exposing them remotely. Snapshots are separate, not one atomic frontier. Missing
contracts fail discovery; an empty stream is not proof of execution completion.

There is no combined edge envelope or client cache here. Applications can independently
accept answers, drive, and read discovery, preserving each phase's observations and
partial failures. Provider progress callbacks are not durable notifications. Admission,
HTTP, authentication, conversation history storage and client correction policy remain
application responsibilities.

### Evidence

The chat-provider batch journey runs this assembly under both native runtimes with
SQLite and serialized Guests. It covers body/cleanup waits, asymmetric answers, partial
acceptance/correction, lost responses, occupied effects, terminal reopen and unchanged
provider delivery. It also exercises distinct normalized tool inputs, one transform
across reopen, wrong-program rejection, stale connection handles and escaped discovery
subscriptions. Physical owner cancellation joins both in-flight tool deliveries; reopen
preserves occupied attempts without redispatch. Type fixtures check heterogeneous tool
results against source and emitted declarations. These are in-process protocol/reopen
journeys, not live provider, OS-crash or deployment guarantees.

The [flight-choice journey](../acceptance/__tests__/applications/flight-chat.acceptance.test.tsx)
reconstructs a v1 tool behavior: an outer model calls an authored tool, the tool asks
for a flight and seat, then requests a travel tip before returning its result to the
outer chat. In the next model round it calls a different authored tool to confirm and
persist that itinerary. SQLite reopens after the second tool's answer and before its
capability delivery; replay retains both model call IDs, executes the save once and
supplies both correlated results to the final model round. The
[tool bodies](../acceptance/examples/flight-chat.ts) use ordinary declarations. The
`travelTip` handler uses the existing scoped model selection, inference preparation and
provider stream; no native work enters the Guest body.

Nested inference deliberately supplies one prompt, no tools, and a scoped model
override. The same sampling facade serves both calls, while the outer chat retains
its model and catalog. `round: 0` is this application's one-shot sampling policy,
not a nested chat loop or a shared round budget. The accepted tip contains text and
model provenance; the child journal records it through the ordinary effect boundary.
No `ctx.sample` API or new sampling primitive is introduced.

Both runtimes reopen SQLite at each question, after nested sample acceptance and between
the two sequential tool completions.
An interrupted acknowledgement replays the accepted tip under changed model policy
without another inference. Provider failure and physical stop leave the unsafe child
attempt occupied; explicit subsequent runs do not fabricate a tool result or retry
the provider. Every advancement is caller-invoked. Booking services are simulated;
structured output, progress projection, MCP delegation and scheduling remain outside
this experiment.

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

`createChatConversation(runtime, options)` exposes scoped `submit`, `answer`,
`continue`, `interactions`, and `read` operations. Install domain validation with
`conversation.around(...)` before invoking `conversation.operations`. The store
owns atomic reservation; submission repairs journal admission on identical retries.
Only completed predecessors permit a successor. Callers own route authorization,
conversation keys, pinned programs, and the storage connection lifetime.

The conversation's `read` uses `program.decode` and declared elicit context schemas to
project accepted history and owned descendant questions. It returns raw tool results
and never acquires a Guest or binds execution. Reads span separate journal snapshots;
they do not promise an atomic snapshot of the whole tree.
