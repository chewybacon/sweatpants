# `@sweatpants/test-rig`

Private deterministic test infrastructure for Sweatpants framework acceptance.

## Start here

Read [the scenario API](src/scenario.ts) and [a message ordering example](../platform-acceptance/src/__tests__/message-order.acceptance.test.ts).
Run the same scenario against in-process and HTTP bindings where possible.
Explain boundary-specific exceptions.

Use `withTestScenario` for buffered provider requests. With `withTestRig`,
unmatched requests poison the rig unless you set `unmatchedRequests: "buffer"`.
Explain each use of `withTestRig` in framework acceptance with a
`scenario-escape-hatch:` rationale.

## Invariants

- Provider requests are consumed FIFO; expectations validate the oldest arrival and never search past it.
- `ScenarioContext.agui.frames()` retains raw observed AG-UI frames (including LSNs) for replay/inspector assertions; `events()` remains the live-run conformance view.
- Every consumed provider request must be answered, failed, disconnected, or aborted.
- Every turn must settle, fail, be cancelled, or be superseded.
- Successful rig cleanup verifies no requests, expectations, turns, or semantic barriers remain.
- The first failure poisons the rig; cleanup diagnostics never replace that primary failure.
- Tests synchronize on semantic events, never sleeps, polling, or manual workflow host cranks.
