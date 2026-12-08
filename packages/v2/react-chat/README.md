# @sweatpan.tsx/chat

React bindings for durable chat tools. The documented surface is five steps:
`defineToolContract` → `definePlugin` → `useChat` → `<ChatSessionProvider>` → `<ChatTranscript>`.
React 19 is the supported peer.

## 1. Declare a browser-safe tool contract

Share one contract module between the server tool body and the browser plugin. It carries
schemas and elicitations only — never the execution body or host capabilities.

```ts
// share/contracts.ts
import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineToolContract } from "@sweatpan.ts/tools/contract";

export const confirm = defineEffect({
  key: "app/share/confirm/1",
  context: z.object({ topic: z.string() }),
  response: z.object({ approved: z.literal(true) }),
});

export const shareContract = defineToolContract({
  id: "app/share/1",
  name: "share_topic",
  description: "Ask the user before sharing a topic.",
  parameters: z.object({ topic: z.string() }),
  elicits: { confirm },
  result: z.object({ shared: z.boolean(), reason: z.string().nullable() }),
});

// server only: branch on a decline with ctx.elicit (ctx.ask.<key> throws instead)
export const shareTopic = shareContract.execute(function* (input, ctx) {
  const reply = yield* ctx.elicit("confirm", { topic: input.topic });
  return reply.ok ? { shared: true, reason: null } : { shared: false, reason: "declined" };
});
```

## 2. Declare the UI plugin

`definePlugin(contract)` is a pure, module-level declaration with no runtime, client, or
answer authority. Every builder stage is immutable and already a valid plugin.

```tsx
import { decline, definePlugin } from "@sweatpan.tsx/chat";

export const shareUI = definePlugin(shareContract)
  .copy({ label: "Share", working: "Asking…", completed: "Done" })
  // Single-step: the component receives the effect context plus `onRespond(value)`.
  .elicit({ confirm: ConfirmShare })
  // …or multi-step: a generator that renders as many steps as it needs.
  // .onElicit({
  //   *confirm(input, ctx) {
  //     const choice = yield* ctx.render(ConfirmShare, { topic: input.topic });
  //     return choice === "yes" ? { approved: true } : decline({ reason: "not now" });
  //   },
  // })
  .selection({ confirm: ({ value, confirming }) => <Approved value={value} busy={confirming} /> })
  .result(({ value }) => <Text>{value.shared ? "Shared" : "Not shared"}</Text>);
```

| Builder method                | Renders                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `.elicit({ key: Component })` | An open question, directly from its decoded context (also on the first and server render).              |
| `.onElicit({ *key(i, ctx) })` | An open question through a generator: `yield* ctx.render(C, props)`, `yield* ctx.ensure(cleanup)`.      |
| `.selection({ key: C })`      | A summary when the question has an accepted or in-flight chosen value (`phase`, `value`, `confirming`). |
| `.answered({ key: C })`       | Every non-open phase (see below) with `input`, `state`, `delivery`, `submitted`, `outcome`.             |
| `.result(Component)`          | A completed tool's result, only after the contract's result schema accepts it.                          |
| `.copy({ … })`                | Per-tool labels passed to `renderTool` as `copy`.                                                       |

Handler input, response, answered props and result types are inferred from the contract.
Synchronous schemas (such as Zod) validate during render, so validated results and selection
summaries appear on the first commit; Promise-returning schemas render once they settle.
Invalid results render an alert instead of the component.

### Declines

Return `decline(error)` from an `.onElicit` generator to answer the question with an authored
domain failure; the tool's `ctx.elicit` receives `{ ok: false, error }`. Sessions from `useChat`
support declines end to end. A custom source may omit `decline`; declining on such a source is
reported through `onPluginError` and the question shows an alert instead of going blank.

### Answered phases

`.answered` renderers receive a total `phase`; only `accepted` and `declined` reflect what the
server accepted:

| `phase`               | Meaning                                                  | Extra fields       |
| --------------------- | -------------------------------------------------------- | ------------------ |
| `pending`             | Waiting; nothing submitted locally                       | —                  |
| `submitting`          | Local answer in flight (`confirming: true`)              | `value`            |
| `unconfirmed`         | Local answer delivery uncertain; retry the same command  | `value`, `error?`  |
| `declining`           | Local decline in flight (`confirming: true`)             | `reason`           |
| `decline-unconfirmed` | Local decline delivery uncertain; retry the same command | `reason`, `error?` |
| `accepted`            | Server accepted an answer (schema-transformed result)    | `value`            |
| `declined`            | Server accepted a domain decline                         | `error`            |
| `cancelled`           | The question was cancelled                               | —                  |
| `failed`              | The source reports delivery failure                      | `error?`           |

`submitted` holds the original local input; `outcome` holds the accepted, schema-transformed
result. Do not transform accepted results again. A domain decline is not cancellation.

## 3–5. Run a chat session and render its transcript

```tsx
import { ChatSessionProvider, ChatTranscript, useChat } from "@sweatpan.tsx/chat";

export function ShareChat() {
  const chat = useChat({ endpoint: "/api/chat", plugins: [shareUI] });
  return (
    <ChatSessionProvider session={chat} onPluginError={(failure) => report(failure)}>
      <ChatTranscript
        messages={chat.messages}
        renderMessage={({ message, children }) => <Bubble from={message.role}>{children}</Bubble>}
        renderText={({ text }) => <Markdown>{text}</Markdown>}
        renderTool={({ part, copy, children, result }) => (
          <Card title={copy?.label ?? part.name}>
            {children}
            {result}
          </Card>
        )}
      />
      {chat.recovery.map((action) => (
        <Button key={action.kind} label={action.label} onClick={() => void action.run()} />
      ))}
      <Composer disabled={!chat.canSend} onSubmit={chat.submit} />
    </ChatSessionProvider>
  );
}
```

- `useChat({ endpoint, plugins }, environment?)` derives tool contracts from `plugins`, connects
  on mount and disconnects on unmount. Config and `environment` (`{ fetch, storage }`) are captured
  on first render; remount to change them. StrictMode reconnects only read state.
- The session exposes `messages`, `phase`, `canSend`, `thinking`, `error`, `recovery` (retry /
  continue / refresh), `threads`, and actions `submit`, `newThread`, `switchThread`, `retry`,
  `resume`, `refresh`. Uncertain commands are retained and require an explicit retry.
- `<ChatSessionProvider session={chat}>` registers the session's plugins and presentation source.
- `<ChatTranscript>` walks messages, text and nested tool parts; you supply the design-system
  slots. `renderTool` receives `children` (nested questions and tools in order) and `result`,
  which is `null` unless the tool completed and its plugin registered `.result(...)`.
- Use `<ToolPartTree part={…} renderTool={…} />` to render a single tool part the same way.

Questions whose tool has no registered plugin (for example a retired tool in persisted history)
render a `No UI registered for …` status; the rest of the thread renders normally.

## Other placements and sources

`<ToolUIProvider plugins source? placement? onPluginError?>` is the lower-level provider that
`<ChatSessionProvider>` wraps.

- `<ToolQuestion question={q} />` renders one question from a folded message tree and works
  without `source` (including under StrictMode).
- `<ToolOutlet placement? execution? question? />` renders questions from `source`. Select
  destinations with `placement={(q) => (q.state === "pending" ? "sidebar" : "inline")}` and render
  one matching outlet per destination. Moving or unmounting an outlet never answers, starts,
  cancels, or closes its source; it only ends local generator scopes.
- `<ToolResult part={…} fallback? />` renders a completed tool part's validated result.

A `ToolPresentationSource` (from `@sweatpan.ts/chat-client`) supplies stable question
snapshots, decoded contexts, accepted outcomes and receiver-bound `respond` / optional
`decline` commands. It owns delivery policy; registering a plugin confers no answer authority.
Commands revalidate at call time; awaiting them does not establish acceptance — render
accepted results from `outcome` and uncertainty from `delivery` / `error`.

## Internal subpath (`@sweatpan.tsx/chat/internal`)

Low-level participant bindings, kept off the documented surface:

- `createChatContext<V, Command, Receipt>()` returns a `{ ChatProvider, useChat }` pair bound to
  an externally owned `ChatClient` from `@sweatpan.ts/chat-client/view`. This `useChat` is a
  zero-argument observer, unrelated to the root `useChat` HTTP session hook.
- `createReactElicitHost(runtime)` and `<ElicitViews host execution? />` render runtime-hosted
  elicitation handlers (`ctx.render(Component, props)`) into a session-local presentation store.

These are used by acceptance consumers that own their own clients and runtimes. Threaded HTTP
chat should use the root surface above.
