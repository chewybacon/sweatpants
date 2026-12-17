# Yo Chat v2

## Run

From the repository root (Node 24.22.0):

```sh
pnpm --filter yo-chat-v2 dev
pnpm --filter yo-chat-v2 build
pnpm --filter yo-chat-v2 preview
```

Open http://localhost:3000. Set `OPENAI_API_KEY` for live chat. The server
defaults to `CHAT_PROVIDER=openai`, `CHAT_MODEL=gpt-6.1-sol` and
`YO_CHAT_DATABASE=data/yo-chat-v2.sqlite`. Reads require no provider key.
The demo has no user authentication. Keep it local.

- `/` supports threaded chat and tic-tac-toe. Deploy the [worker](src/server/chat-worker.mjs)
  with its imports and package manifest. SQLite and provider calls stay on the host.
- `/chat/cards` uses the same [card tool](src/tools/pick-card.ts) as the standalone picker.
- `/chat/dice` lets a player roll a [skill check](src/tools/skill-check.ts).
- `/chat/flight` simulates booking a flight and choosing a seat. No payment occurs.

## Start with the conversation

Follow these files for the main integration path:

1. `tools/pick-card.ts` authors the tool, description, capabilities and elicitation.
2. `server/card-chat-program.ts` declares the app ID, system prompt and tool alias;
   `server/card-capabilities.ts` installs recorded draws; offered-card validation lives on `chooseCard`.
3. `server/chat.ts` calls `createNodeChatApp` from `@sweatpan.ts/agent/node`.
   The package owns SQLite lifetimes, turn sequencing, projection and SSE handlers.
4. `card-chat/CardChat.tsx` supplies endpoint, copy and `tools={[cardUI]}` to the existing
   Astryx `ChatDemoPage`. The page calls `useChat({ endpoint, tools })`, maps
   `messages` directly and renders each tool part with `<ToolView part tools renderTool />`.
   Recovery buttons come from `phase.kind === "unconfirmed"` (`retry` / `check`) and
   `phase.kind === "paused"` (`resume`); a healthy in-flight send is `sending` with no retry.

The plain/main chat and flight page use the same package interfaces. The browser
imports only tool declarations, schemas and browser-safe client/React packages.

The server owns chat commands. Disconnecting stops the reader. Reloading
reads accepted history. Retry an unconfirmed command with its original identity.

## Design system

Follow [Astryx conventions](AGENTS.md). After changing the Rosé Pine theme,
run `pnpm theme:build` in this app. Keep the Vite `?url` stylesheet link for SSR.

## Standalone picker: durable RPC

`/examples/tool-rpc` demonstrates start, pick a card, and view the result without a model.
`src/cards/CardPicker.tsx` uses Astryx buttons, the local `useStandaloneTool` hook and the shared `cardUI`
tool UI. `@sweatpan.ts/vite` strips server execution bodies,
capabilities, sampling opt-ins, and server-only imports in client builds while keeping SSR intact.

This tab retains its execution ID in sessionStorage before starting. A choice retains
the exact card and resolution grant before sending an answer. Until its outcome is
confirmed, all choices remain visible but disabled and “Retry same answer” resends that command.
“Check status” only reads. An uncertain start retries the same execution ID. Reloading
reads the server's state, restores a pending choice, or shows the completed result;
it never automatically submits an answer. “Pick another card” creates a new execution
only after the current one is terminal. Closing the tab discards this local resume
pointer; it does not cancel or delete the server's execution.

## Standalone tool backend

`src/tools/pick-card.ts` authors the tool with `defineTool`, `defineEffect` and `ctx.elicit`.
`src/server/card-handlers.ts` is the composition site: one `createToolHost` with
`sqliteToolStorage` and `installCardDeck`, the same effect installer the card chat uses.
`src/standalone/server.ts` binds that host's commands to Start and defines this example's JSON view. The shared tools assembly owns admission, acquisition, recovery,
participant routing and validated answer ingress. Its scoped command API is also
available directly, without HTTP. Start routes only validate the HTTP envelope and
own the native request task.

Use one caller-generated UUID for an invocation at `/api/cards/<execution>`:

- `POST`: submit `{ "input": {} }` to admit and advance to the card question. Reusing the ID resumes the same invocation.
- `GET`: read the retained view without advancing. An unadmitted ID returns 404.
- `PUT`: submit `{ "grant": { "requestId": "…", "resolutionId": "…" }, "outcome": { "ok": true, "value": { "rank": "Q", "suit": "hearts", "display": "Q♥" } } }` using a `grant` from the waiting view's `waiting` list and an offered card object. Add that wait's `target` to answer an owned child wait. It returns an acceptance receipt, duplicate flag and completed view.

Identical answer retries recover the receipt. Wrong grants and conflicting answers reject;
they do not select a new card. Malformed command envelopes return 400 and foreign-origin writes return 403.
Invocation failures return `{ error, message, target }` with a status chosen from `InvocationError.kind`:
404 not found, 409 conflicting, unknown or revoked grants, 422 invalid input or answers and 403 targets
outside the invocation tree. Other journal/runtime failures propagate through Start’s error boundary. A failed or lost
response does not prove that nothing was committed: reread or retry the identical command.
Acceptance and advancement are separate durable steps; POST or an identical PUT can finish
advancement after interruption. GET never does that work automatically.
