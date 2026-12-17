# `@sweatpants/test-rig`

Private deterministic test infrastructure for Sweatpants framework acceptance.

## Start here

Read [the scenario API](src/scenario.ts) and [a message ordering example](../platform-acceptance/src/__tests__/message-order.acceptance.test.ts).
Run the same scenario against in-process and HTTP bindings where possible.
Explain boundary-specific exceptions.

## Mental model

A scenario controls both external actors around the framework under test:

```text
scenario user  -> real chat client/session -> real handler/runtime -> simulated model API
scenario user  <- elicitations/transcript  <- real handler/runtime <- scenario model responses
```

The script performs a cause and then consumes its consequence:

```ts
const turn = yield * conversation.send("hello");
const request = yield * s.model.request();
yield * request.respond.text("hi");
const transcript = yield * turn.settled();
```

This is race-free because scenario mode buffers model requests and elicitations until the script consumes them.

## Vocabulary

- `s.conversation(options)` creates or reuses a durable conversation.
- `yield* conversation.send(message)` returns a first-class turn.
- `yield* s.model.request(expectation?)` consumes the next provider request.
- `yield* request.respond.*` controls the provider response.
- `yield* turn.elicit(key)` consumes a named elicitation.
- `yield* turn.textDelta(expectation)` observes streamed text.
- `yield* turn.settled()` requires successful completion.
- `yield* turn.failure(expectation?)` requires failure and optionally validates it.
- `yield* turn.cancel()` waits for server-side cancellation.
- `yield* conversation.supersede(message)` replaces an active turn.
- `yield* conversation.reopen()` creates a fresh client session with the same durable ID.
- `s.streams` exposes causal response-stream open/event/checkpoint/reconnect operations.

## Two authoring levels

### Scenario API (default)

`withTestScenario` is the normal acceptance-test surface. It always enables buffered provider arrivals and runs the generator script in an Effection scope.

### Promise barriers (advanced escape hatch)

`withTestRig`, `rig.model.expectRequest`, and raw chat/transport handles remain available for unusual interactions. Low-level `withTestRig` retains fail-fast unmatched-request poisoning by default. Set `unmatchedRequests: "buffer"` only when intentionally mixing the low-level API with causal consumption.

Framework acceptance use of the escape hatch requires a `scenario-escape-hatch:` rationale.

## Invariants

- Provider requests are consumed FIFO; expectations validate the oldest arrival and never search past it.
- `ScenarioContext.agui.frames()` retains raw observed AG-UI frames (including LSNs) for replay/inspector assertions; `events()` remains the live-run conformance view.
- Every consumed provider request must be answered, failed, disconnected, or aborted.
- Every turn must settle, fail, be cancelled, or be superseded.
- Successful rig cleanup verifies no requests, expectations, turns, or semantic barriers remain.
- The first failure poisons the rig; cleanup diagnostics never replace that primary failure.
- Tests synchronize on semantic events, never sleeps, polling, or manual workflow host cranks.
