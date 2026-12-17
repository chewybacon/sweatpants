# Chat context assembly

`createChatContext(composition, name)` exposes preparation through the ordinary
scoped `createApi` mechanism. Its default `prepare` driver calls `prepareChatInference`.
Use `around` to compose strategies and `install` to replace the driver within a scope.

```ts
const context = createChatContext(runtime.composition, "chat-context");
yield *
  context.around({
    *prepare([input], next) {
      const history = selectCompletedWindow(input.history);
      return yield* next({ ...input, history });
    },
  });
const inference = yield * context.operations.prepare({ model, history, tools });
```

Here `selectCompletedWindow` is application policy. A strategy can read scoped
contexts, select a window, or apply a summary using the compaction helpers below.
Delegating to `next` retains the default compatibility and complete-tool-group checks;
a replacement driver or short circuit owns its own validation.

`prepareChatInference` prepares a detached model-facing context from accepted history
and an explicit selected model. It returns `{ model: { provider, api, id }, request }`.
Use this entire value as the input of a journaled model effect. Its handler resolves
the pinned selection, consumes the provider stream and returns the complete response.
Provider credentials and executable drivers never enter that input.

```ts
const inference = prepareChatInference({
  model: selectedModelInfo,
  history,
  tools,
  foreignReasoning: "omit",
});
const result = yield * capabilities.sample(inference);
if (result.ok) {
  history.push({ ...result.value.message, model: inference.model });
}
```

Each assistant entry records its provider, API and model ID. Pin the underlying
configuration too. For explicit selection, record the choice before inference
and honor it on delivery. For dynamic selection, see [host policy](#host-model-and-sampling-policy).

Switches happen at inference boundaries after all outstanding tool calls have matching
results. Assembly rejects duplicate call IDs, unmatched results and unresolved tool
rounds. It retains tool IDs, names, arguments, error disposition and result order.
Changing the available tools does not erase earlier completed calls/results.

Foreign reasoning rejects by default. Explicit `foreignReasoning: "omit"` removes
foreign reasoning parts (including opaque signatures) and clears foreign tool thought
signatures. Same-model reasoning is preserved. A foreign reasoning-only message is
omitted when no content remains. This changes only the provider view, never accepted
history. It does not assert that all provider transcript formats are interchangeable;
adapters still validate their own format, tool and media restrictions.

Model input modalities, requested reasoning levels and output limits are checked before
dispatch. Use `measureContextBudget` with a count of the prepared request.

## Explicit compaction

`prepareChatCompaction(history, through)` selects a detached prefix `[0, through)`.
The current view must be complete, and the cut cannot leave any tool call without
its result. Empty, instruction-only and out-of-range prefixes reject. Boundary
selection is explicit policy; this helper does not choose what facts may be lost.

Journal the request and summary through an effect. Include dynamic model and
prompt choices in its input. Validate the summary as a nonblank string before acceptance.

```ts
const request = prepareChatCompaction(history, through);
const answer = yield * capabilities.summarize(request);
if (!answer.ok) {
  throw new Error("Summary failed");
}
const view = applyChatCompaction(history, request, answer.value);
const inference = prepareChatInference({ model, history: view, tools });
```

`applyChatCompaction` verifies the exact original prefix (JSON object-key order does
not matter). It returns prefix system/developer instructions unchanged, a labelled
user message containing the summary, then the unchanged suffix. The generated
summary is not promoted to system/developer authority. Original history and journal
entries are never deleted or rewritten. Appended complete suffixes are allowed;
changed prefixes and summaries from another conversation view reject. For repeated
compaction, anchor the next request to the already-compacted view explicitly.

The anchor currently stores the full prefix rather than a hash or revision reference.
This is O(prefix size) storage/comparison and may duplicate journal data. It reduces
model input, not journal size or replay cost. Summary quality and actual token savings
are policy concerns: count the resulting inference request before dispatch. An
execution checkpoint remains a separate mechanism.

## Guest chat loop

`streamChat(scope, { history, tools, sample })` is the primary
implementation: a single-owner pull stream of `ChatLoopEvent` values ending in a
`ChatLoopResult`. Pass the Guest's logical scope; acquisition registers invalidation
there. It runs model rounds only as the consumer pulls, using sequential tool callbacks
by default or an explicit batch executor.

```ts
return (
  yield *
  scope.scoped(function* (owner) {
    const events = yield* streamChat(owner, options);
    while (true) {
      const item = yield* events.next();
      if (item.done) {
        return item.value;
      }
      yield* recordProgress(item.value); // Application domain operation.
    }
  })
);
```

`runChat(scope, options)` drains that same stream in a child logical scope and
awaits the optional `event` callback between pulls.
Omitting the callback drains progress without recording. Consumer failure or early
exit must exit the owning scope; failure outside `next` does not itself poison a
subscription. Duplicate subscriptions and overlapping pulls reject. The terminal
result is available after consuming the final assistant event. Native or UI readers
must not drive this Guest source; hosted activation can own its execution independently.

`sample({ round, history, tools })` yields a recorded domain exchange and returns an
Outcome containing either a sample with model provenance or a sampling-policy denial.
Round is zero-based and comes from the stream, not a mutable middleware counter.
Native scoped APIs must not be yielded directly inside the Guest. The Host chooses
the model, prepares/counts context and invokes the provider through the APIs below.
The loop sequences accepted results; it has no model-selection or round-limit policy.

Each catalog entry pairs model-facing tool metadata with an already-granted
`call` operation. Metadata grants no authority. The loop checks the entire batch's
names and nonempty, unique call IDs before invoking any tool. Input schema validation
remains with each Host handler; this is not atomic validation of all tool inputs.
Tools run in order and may park through existing owned-tool hosting. Applications
format authored failures explicitly as content with `isError: true`; delivery
exceptions propagate without conversion or retry.

Returned history contains the complete logical conversation, correlated tool results
and accepted model provenance. Caller history and progress data are detached. Catalog
and Guest consumption order must remain reproducible across journal replay.

## Host model and sampling policy

`createChatModel(composition, name, driver)` exposes `select(request)` through scoped
installation and middleware. `createChatSampling(composition, name, driver)` exposes
stream-first `stream(request)` and consumes that model facade's operations internally.
Bind one facade per intended policy boundary; give distinct capabilities distinct names.

```ts
const models = createChatModel(runtime.composition, "chat.selection", {
  *select(request) {
    return request.round === 0 ? planner : responder;
  },
});
const sampling = createChatSampling(runtime.composition, "chat.sampling", {
  model: models.operations,
  stream(model, request) {
    // Application driver: use context.prepare, counter.count and provider.stream.
    return inferStream(model, request);
  },
});
yield * sampling.around(limitChatRounds(4));
yield * effects.install(sampleEffect, (req) => drainSample(sampling.operations.stream(req)));
```

`inferStream` yields provisional text deltas and returns `{ model: { provider, api, id }, response }`
plus optional metadata. Use `drainSample(sampling.operations.stream(request), onDelta?)`
for the terminal `Outcome`. The default driver checks provenance against the selected
model. Replacement drivers and short-circuit middleware must perform that check.

`limitChatRounds(maxRounds)` is optional ordinary sampling middleware. Configuration
must be a positive safe integer. It rejects exhausted/invalid rounds before selection
or provider dispatch. After inference on the last allowed round, it rejects a tool
batch before Guest tool invocation, retaining the completed sample in the denial.
A final answer remains allowed. Install it outside caching/short-circuit layers when
it must govern those results as well. Child scopes may add stricter limits; existing
outer middleware still applies. This is trusted policy, not an unbypassable boundary.

Expected denials use `{ ok: false, error: { code, message, sample? } }`. Record that
Outcome through the effect boundary. A denial is not a thrown delivery failure: once
accepted, reopening with a larger limit does not re-run inference or turn it into an
allowed tool batch. The Guest surfaces the recorded denial as failure. Delivery
exceptions escape unsettled. A denied sample stays in the error.

An accepted success records the selected model and response. Recovery replays it
without invoking model policy, preparation or providers again; the next unaccepted
inference can see a new scoped policy. Selection is not independently pinned before
sample acceptance. If a decision must survive failed/unaccepted attempts too, pin it
in admitted input or a separate recorded exchange. Never treat this API as permission
to retry uncertain provider delivery.

## Recoverable progress

The stream returns detached `ChatLoopEvent` values; the optional runner callback receives
those same values: `assistant`,
`tool-started`, `tool-batch-started`, and `tool-completed`. Assistant messages retain model provenance and
all content, including reasoning and media. They are trusted application data, not
automatically safe public UI frames. Apply explicit projection/access policy before
publication.

```ts
*event(event) {
  const accepted = yield* capabilities.progress(event);
  if (!accepted.ok) {
    throw new Error("Progress rejected");
  }
}
```

Here `progress` is an application-defined recorded effect. Its Host handler can
acknowledge the fact without publishing anything. `createJournalPresentation` can
later read accepted progress requests with stable receipts, even when publication
was lost or the next tool is waiting. A client can deduplicate by receipt. This does
not supply a persistent public event store or exactly-once transport.

The callback itself is not intrinsically durable: it runs again during Guest replay.
Direct I/O in it can repeat; yielding a recorded capability makes accepted handling
replay-safe. Adding or removing the callback changes the program's replay contract.
Its failures propagate and prevent subsequent orchestration. Tool start records intent
before calling the tool, not proof of external delivery. Completion follows the tool's
returned authored result; thrown delivery errors emit no completion. Malformed model call sets
emit no progress; a budget-denied sample produces no normal progress or tool starts. Live provider deltas remain separate provisional output.

## Explicit tool-batch execution

`ChatStreamOptions` and `ChatLoopOptions` support two modes:

- Default: catalog entries include `definition` and `call`. Chat invokes each call in
  model order and emits the existing per-tool start/completion events.
- Explicit executor: catalog entries need only `definition`, and `executeTools(calls)`
  receives the complete nonempty model call set after call-ID and catalog validation.
  With `allowUnknownToolNames: true`, the executor also receives unlisted nonempty
  names so it can return a correlated rejection. Call IDs still undergo validation.
  Tool input schemas and invocation authority still belong to the executor/Host assembly.
  Any per-tool callbacks present on reused entries are ignored in this mode.

The executor returns `Operation<readonly ChatToolResult[], CapabilityRequest>`:

```ts
type ChatToolResult = {
  readonly toolCallId: string;
  readonly content: ChatContent;
  readonly isError: boolean;
};
```

It may choose sequential or owned-concurrent work through domain capabilities. It
cannot yield native Host operations directly. Exactly one result is required for each
call ID; return order may differ. Duplicate, foreign and missing IDs reject the entire
result set before any tool-history append or completion event. Authored error content
(`isError: true`) remains ordinary correlated model input; thrown execution errors do
not become fabricated tool results. An empty model call set ends the loop without
invoking the executor or emitting a batch-start event.

Progress in explicit mode is `assistant` → `tool-batch-started` → executor → one
`tool-completed` per result in original call order. Batch start means the next pull will
invoke the executor, not proof that work started physically. Completion means the joined
executor returned that result, not its real-time settlement order. While a batch is
parked, use the independently observed execution tree for individual waits and cleanup
state. If the executor throws or returns invalid correlation, no completions are emitted.
