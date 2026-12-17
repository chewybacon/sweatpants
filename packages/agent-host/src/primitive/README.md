# Runtime-portable chat activation

`@sweatpants/agent-host/primitive/activation` exposes the chat/journal execution
boundary. HTTP admission, authorization, projection and journal ownership remain
with the application host.

```ts
import { startChatActivation } from "@sweatpants/agent-host/primitive/activation";
import { runtime } from "@sweatpants/runtime-effection";
import { effection as composition } from "@sweatpants/standard-durability-effection";

const execution = startChatActivation(runtime, composition, capabilities, input, journal, {
  publish(event, request) {
    /* provisional model output */
  },
  accepted() {
    /* an outcome is now durably accepted */
  },
});
const activation = await execution.result; // completed or parked
// During execution: await execution.cancel();
```

The caller owns the journal and must keep it open until `result` or `cancel()` has
settled. Disposing an activation is distinct from persisting a logical Stop command.

For scoped composition, `activateChat(composition, capabilities, input, journal, events)` returns
an iterable operation without starting another root runtime. This lets API/context
bindings remain visible to model handlers. `startChatActivation` delegates to this
same operation. The caller still owns the journal lifetime.

`execution: local({ worker })`, `inProcess()` and `routeTools(...)` select
per-tool placement using the existing execution adapter API. The host keeps the
chat loop, model requests, native effects and the single journal. Preparation
validates route coverage before admission; each activation runs the prepared
setup within its native scope. An omitted execution option uses in-process tools.

Effect retry behavior comes from each declaration's `retrySafety.mode`. The journal
records an attempt before dispatch. If recovery finds no accepted outcome,
`repeatable` permits another dispatch; `unsafe` throws `outcome_unknown` without
calling the handler again. Accepted outcomes replay without dispatch under either
policy. This detects uncertainty, not whether the effect actually happened.

A Stop receipt confirms admission. A retry still targets the original turn.
An unresolved unsafe attempt blocks settlement. If another turn has begun,
the [host](app.ts) reports `INTERRUPT_ALREADY_SETTLED` without cancelling it.
