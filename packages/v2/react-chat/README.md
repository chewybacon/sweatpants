# @sweatpan.tsx/chat

React 19 bindings for durable tools. Follow the [card tool](../../../apps/yo-chat-v2/src/tools/pick-card.ts)
through its [UI declaration](../../../apps/yo-chat-v2/src/cards/card-ui.tsx)
and [chat page](../../../apps/yo-chat-v2/src/chat/ChatDemoPage.tsx).
The [workflow playground](../../../apps/yo-workflow-v2/src/Playground.tsx) uses
`usePlayground` with the same tool UI contract.

## Declare a tool UI

Call `defineToolUI(tool, config)` at module scope. Use `sweatpants()` from
`@sweatpan.ts/vite` to strip execution bodies, capabilities, sampling opt-ins
and server-only imports from browser builds. Without Vite, pass a contract
from `defineToolContract` in `@sweatpan.ts/tools/contract`.

| Option         | Renders                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `interactions` | A waiting interaction, keyed by elicit alias. A component or a `function*` generator.          |
| `summary`      | An interaction once a reply is in flight, unconfirmed, replied, declined, cancelled or failed. |
| `result`       | The completed tool result, only after the contract's result schema accepts it.                 |
| `render`       | Optional framing for this tool (overrides `<ToolView renderTool>`).                            |
| `copy`         | Display labels passed to `renderTool` / `render` as `copy`.                                    |

Input, reply, summary and result types are inferred from the contract. Unknown option keys,
unknown elicit aliases and duplicate effect identities throw at definition time.

A component receives the effect input plus `onRespond`, `onDecline` and
`isDisabled`. For multiple steps, see the [dice interaction](../../../apps/yo-chat-v2/src/dice/dice-ui.tsx).
Its generator yields `ctx.render` for each step and returns one reply.

While `canRespond` is false, components ignore clicks. Generators can advance
local steps but hold terminal submission. Their `ctx.ensure` cleanup runs when
the interaction stops waiting with idle delivery or unmounts. Rejected replies,
unsupported declines and generator errors reach `onError` and the error fallback.

See [summary phases](src/contracts.ts) for reply and decline fields. Only
`replied` and `declined` confirm server acceptance. The `value` in `sending`
and `unconfirmed` has already passed through response validation and resolution.

## Chat sessions

`useChat({ endpoint, tools?, decodeEvent? }, environment?)` derives interaction contracts from
`tools`, connects on mount and disconnects on unmount. Config and `environment`
(`{ fetch, storage }`) are captured on first render; remount to change them. StrictMode
reconnects only read state. See [ChatSession](src/contracts.ts).

A healthy in-flight command is `sending`; `unconfirmed` (with `retry` and `check`) appears only
when a retained command is not being delivered, after a lost confirmation or a page reload.
Retained commands are never retried automatically.

### `<ToolView>`

Define `renderTool` as a stable module-level component (never an inline arrow function), because
`<ToolView>` renders it as a React component (`createElement(renderTool, props)`); an inline
function would remount nested interactions and reset running generators on every parent render.

`<ToolView part tools nested? renderTool? fallback? onError? />` renders one `ToolPart` anywhere —
inside a transcript or a standalone widget — with no provider. It indexes `tools` by durable
program and by model-facing name, so a pre-admission `phase === "starting"` part already receives
its tool's `copy`. Nested child tools and interactions render recursively in order.

- A tool-level `render` frames its part; otherwise `renderTool`; otherwise children and result
  render unframed. Both receive `{ part, nested, copy, children, result, value }`. `result` is
  `null` unless the part completed and its tool registered `result`; `value` is the validated
  completed result.
- `fallback(info)` replaces the default `<p role="status">` / `<p role="alert">` output for
  `unregistered-tool`, `unregistered-interaction`, `error` and `invalid-result`. Interactions of a
  retired tool in persisted history render the fallback; the rest of the thread renders normally.
- Mounting or unmounting a `ToolView` never replies to, starts or cancels a durable tool; it only
  ends local generator scopes.

Any `ToolInteractionView` source works: convert a standalone snapshot into a `ToolPart` and
render `<ToolView part={part} tools={tools} />`.

For acceptance consumers with externally owned clients or runtimes, see
[the internal bindings](src/internal.ts). The internal context's zero-argument
`useChat` observes an existing client. The root hook owns its HTTP session.
