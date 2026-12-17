# @sweatpan.tsx/chat

React bindings for durable chat tools. The whole runtime surface is three values:

- `useChat(config, environment?)` — own one HTTP chat session.
- `defineToolUI(tool, config)` — declare a tool's browser UI once, at module level.
- `<ToolView part tools />` — render one tool part with its nested interactions and result.

No providers, outlets or runners. React 19 is the supported peer.

## 1. `tool.ts` — single-file tool definition

Define each tool once with `defineTool(...)`. Add `sweatpants()` from `@sweatpan.ts/vite`
to `vite.config.ts` so browser builds strip `.capabilities(...)`, `.samples()`, `.execute(...)`,
and server-only imports automatically while SSR and server builds keep the full body.

```ts
// share/tool.ts
import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool } from "@sweatpan.ts/tools";

export const confirm = defineEffect({
  key: "app/share/confirm/1",
  context: z.object({ topic: z.string() }),
  response: z.object({ approved: z.literal(true) }),
});

// ctx.elicit returns an Outcome so the body can branch on a decline (use unwrap to throw on rejection).
export const shareTopic = defineTool("app/share/1")
  .named("share_topic")
  .description("Ask the user before sharing a topic.")
  .parameters(z.object({ topic: z.string() }))
  .elicits({ confirm })
  .execute(function* (input, ctx) {
    const reply = yield* ctx.elicit.confirm({ topic: input.topic });
    return reply.ok ? { shared: true, reason: null } : { shared: false, reason: "declined" };
  });
```

Without Vite, you can declare a contract-only module with `defineToolContract` from
`@sweatpan.ts/tools/contract` and pass it to `defineToolUI`.

## 2. `ui.tsx` — tool UI

`defineToolUI(tool, config)` is a pure declaration with no runtime, client or reply
authority. Import the tool directly; `@sweatpan.ts/vite` turns it into a browser-safe
contract in client bundles.

```tsx
// share/ui.tsx
import { defineToolUI } from "@sweatpan.tsx/chat";
import { shareTopic } from "./tool.ts";

function ConfirmShare({
  topic,
  onRespond,
  onDecline,
  isDisabled,
}: {
  readonly topic: string;
  readonly onRespond: (value: { approved: true }) => void;
  readonly onDecline?: (reason?: unknown) => void;
  readonly isDisabled?: boolean;
}) {
  return (
    <>
      <Button
        label={`Share ${topic}`}
        isDisabled={isDisabled}
        onClick={() => onRespond({ approved: true })}
      />
      <Button
        label="Not now"
        isDisabled={isDisabled}
        onClick={() => onDecline?.({ reason: "not now" })}
      />
    </>
  );
}

export const shareUI = defineToolUI(shareTopic, {
  copy: { label: "Share", working: "Asking…", completed: "Done" },
  interactions: {
    // Single-step: a component receiving the effect context plus onRespond / onDecline / isDisabled.
    confirm: ConfirmShare,
    // …or multi-step: a generator that renders as many steps as it needs.
    // *confirm(input, ctx) {
    //   yield* ctx.ensure(() => analytics.close());
    //   const choice = yield* ctx.render(YesNo, { question: `Share ${input.topic}?` });
    //   return choice === "yes" ? { approved: true } : ctx.decline({ reason: "not now" });
    // },
  },
  summary: {
    confirm: (props) => (
      <Text>
        {props.input.topic}: {props.phase}
      </Text>
    ),
  },
  result: ({ value }) => <Text>{value.shared ? "Shared" : "Not shared"}</Text>,
});
```

| Option         | Renders                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `interactions` | A waiting interaction, keyed by elicit alias. A component or a `function*` generator.          |
| `summary`      | An interaction once a reply is in flight, unconfirmed, replied, declined, cancelled or failed. |
| `result`       | The completed tool result, only after the contract's result schema accepts it.                 |
| `render`       | Optional framing for this tool (overrides `<ToolView renderTool>`).                            |
| `copy`         | Display labels passed to `renderTool` / `render` as `copy`.                                    |

Input, reply, summary and result types are inferred from the contract. Unknown option keys,
unknown elicit aliases and duplicate effect identities throw at definition time.

### Single-step components vs generators

- **Components** render directly during render (SSR-safe, no first-frame flash) with
  `{ ...input, onRespond, onDecline, isDisabled }`. Inline arrow components need annotated props;
  named components are inferred.
- **Generators** (`function*`) run in a local hook owned by the mounted interaction.
  `ctx.render(Component, props)` shows a step (injecting reactive `isDisabled` automatically) and
  resumes with its `onRespond(value)`; `ctx.ensure(cleanup)` registers local cleanup; return a
  reply value or `ctx.decline(error)`.

While an interaction is waiting with idle delivery its controls stay mounted, even when
`canRespond` dips because of unrelated activity: single-step components receive
`isDisabled: true` and clicks are ignored; generator steps receive reactive `isDisabled: true`,
can still advance purely local intermediate steps (such as a roll animation), and hold any
terminal submission until `canRespond` returns. Generators run their `ctx.ensure` cleanups as
soon as the interaction leaves that state or the view unmounts (including StrictMode remounts).

A decline on a source without `decline`, a throwing generator, or a rejected reply is reported
through `<ToolView onError>` (default `console.error`) and the interaction renders the `error`
fallback.

### Summary phases

`summary` components receive `{ input, phase, … }`. Only `replied` and `declined` reflect what the
server accepted. For `sending` and `unconfirmed`, the local reply has already passed through
`effect.response` and `effect.resolve`, so `value` is always the domain value `R`.

| `phase`               | Meaning                                      | Extra fields                           |
| --------------------- | -------------------------------------------- | -------------------------------------- |
| `sending`             | Local reply in flight                        | `value`                                |
| `unconfirmed`         | Local reply delivery uncertain               | `value`, `error?`, `retry?`, `check?`  |
| `replied`             | Server accepted a reply (schema-transformed) | `value`                                |
| `declining`           | Local decline in flight                      | `reason`                               |
| `decline-unconfirmed` | Local decline delivery uncertain             | `reason`, `error?`, `retry?`, `check?` |
| `declined`            | Server accepted a domain decline             | `reason`                               |
| `cancelled`           | The interaction was cancelled                | —                                      |
| `failed`              | The source reports delivery failure          | `error?`                               |

## 4. Run a chat session and render tools

Define `renderTool` as a stable module-level component (never an inline arrow function), because
`<ToolView>` renders it as a React component (`createElement(renderTool, props)`); an inline
function would remount nested interactions and reset running generators on every parent render.

```tsx
// share/ShareChat.tsx
import { ToolView, useChat, type ToolUIRenderProps } from "@sweatpan.tsx/chat";
import { shareUI } from "./ui.tsx";

const tools = [shareUI];

function ToolCard({ part, copy, children, result }: ToolUIRenderProps) {
  return (
    <Card title={copy?.label === false ? undefined : (copy?.label ?? part.name)}>
      {part.phase === "starting" && <Text>{copy?.working ?? "Working…"}</Text>}
      {children}
      {result}
    </Card>
  );
}

export function ShareChat() {
  const chat = useChat({ endpoint: "/api/chat", tools });
  const { phase } = chat;
  return (
    <>
      {chat.messages.map((message) => (
        <Bubble key={message.id} from={message.role}>
          {message.parts.map((part, index) =>
            part.type === "tool" ? (
              <ToolView key={part.id} part={part} tools={tools} renderTool={ToolCard} />
            ) : (
              <Markdown key={index}>{part.text}</Markdown>
            ),
          )}
        </Bubble>
      ))}
      {chat.error && <Text role="alert">{chat.error}</Text>}
      {phase.kind === "sending" && <Text role="status">Sending…</Text>}
      {phase.kind === "unconfirmed" && (
        <>
          <Button label="Retry same command" onClick={() => void phase.retry()} />
          <Button label="Check status" onClick={() => void phase.check()} />
        </>
      )}
      {phase.kind === "unavailable" && (
        <Button label="Retry connection" onClick={() => void phase.retry()} />
      )}
      {phase.kind === "paused" && <Button label="Continue" onClick={() => void phase.resume()} />}
      <Composer disabled={phase.kind !== "idle"} onSubmit={chat.send} />
    </>
  );
}
```

`useChat({ endpoint, tools?, decodeEvent? }, environment?)` derives interaction contracts from
`tools`, connects on mount and disconnects on unmount. Config and `environment`
(`{ fetch, storage }`) are captured on first render; remount to change them. StrictMode
reconnects only read state. It returns:

```ts
interface ChatSession {
  phase: ChatPhase; // loading | idle | sending | running | waiting | unavailable | unconfirmed | paused
  messages: Messages;
  error?: string;
  send(prompt: string): Promise<void>;
  refresh(): Promise<void>;
  threads: {
    current?: string;
    list: readonly { id: string; title: string }[];
    create(): Promise<void>;
    select(id: string): Promise<void>;
  };
}
```

A healthy in-flight command is `sending`; `unconfirmed` (with `retry` and `check`) appears only
when a retained command is not being delivered, after a lost confirmation or a page reload.
Retained commands are never retried automatically.

### `<ToolView>`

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

## Internal subpath (`@sweatpan.tsx/chat/internal`)

Low-level participant bindings, kept off the documented surface:

- `createChatContext<V, Command, Receipt>()` returns a `{ ChatProvider, useChat }` pair bound to
  an externally owned `ChatClient` from `@sweatpan.ts/chat-client/view`. This `useChat` is a
  zero-argument observer, unrelated to the root `useChat` HTTP session hook.
- `createReactElicitHost(runtime)` and `<ElicitViews host execution? />` render runtime-hosted
  elicitation handlers (`ctx.render(Component, props)`) into a session-local presentation store.

These are used by acceptance consumers that own their own clients and runtimes. Threaded HTTP
chat should use the root surface above.
