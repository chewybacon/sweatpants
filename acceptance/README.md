# Legacy framework acceptance

Start iterating from
[`react-plugin.acceptance.test.tsx`](./__tests__/application-composition/react-plugin.acceptance.test.tsx).
It authors a public client, application, tool and elicitation plugin, then exercises
them through real HTTP with a protocol-controlled external model.

## Execution is the configuration point

Authoring tests select the test runtime:

```ts
createChatApp({
  // application identity, storage, model and setup
  tools: [bookTrip],
  execution: testToolRuntime(),
});
```

[`testToolRuntime`](./support/test-tool-runtime.ts) implements the same execution
adapter contract as `local`. It uses the existing local invocation resource
factory without a worker: authored tool bodies, parameter validation, typed
elicitation, nested sampling and lifecycle run through the real invocation
engine in the host process. It supplies no scripted tool results or alternate
client/server behavior. This adapter currently supports ordinary authored tools;
durable program placement must be configured explicitly.

Worker-specific tests configure placement explicitly:

```ts
execution: local({
  worker: resolve("__tests__/tool-runtimes/local-worker/fixtures/tool-worker.mjs"),
});
```

## Run

```sh
pnpm --filter @sweatpants/acceptance test  # all authoring, recovery, runtime and host-crash cases
pnpm --filter @sweatpants/acceptance check
```

Storage scenarios own their backing state. Postgres requires local server binaries
(`initdb`, `pg_ctl`); install PostgreSQL 17 or set `PG_BIN` to its `bin` directory.
The rig discovers Debian's versioned installation automatically, creates a unique
cluster and loopback port, and removes it after the scenario. Run as a non-root
user, as required by `initdb`. It never connects to or resets a developer database.
D1 uses real local Miniflare/workerd; no remote service credentials are needed.
All cases stay in the same acceptance command and fail if prerequisites are absent.

The Flowmode program rig uses the public compiler/linker/kernel, journal and
shared driver APIs. Language-runtime scenarios have no model call to simulate;
HTTP storage scenarios retain the protocol-controlled model and real client/server.

## Test authoring

Arrange each test with the authored plugins:

```ts
using ui = yield * useUI(rig, { plugins: [tripPlugin] });
```

`useUI` creates the public client and mounts `TripChat`. It defaults to thread
`trip` and API `/assistant/chat`; both can be overridden. `using` unmounts the UI,
and the Effection scope awaits client cleanup. The client is available as
`ui.client` for direct observation.

Use Effection generators with Arrange / Act / Assert sections. Keep interactions,
model responses and assertions visible in the test body, separated by whitespace
and short comments. Inspect actual wire items without history normalization.
The Test Rig conversation/turn facade is not used. DOM support waits on
mutations without sleeps or polling loops; it does not send messages, click
controls or assert behavior.

Cloudflare Worker fixtures have a separate typecheck to keep their runtime
globals separate from React/Node fixtures. Both typechecks run through
`pnpm --filter @sweatpants/acceptance check`.

Typechecks and executable tests resolve `development` source exports. The test
command passes that condition to Node so child hosts and tool workers use the
same source; no prior workspace build is required. These are deterministic
HTTP/jsdom acceptance checks, not browser-presentation or live-provider certification.

## Host crash boundary

[Host crash tests](__tests__/host-crash/durable-recovery.acceptance.test.tsx)
kill a child with `SIGKILL`, reopen SQLite and count effect executions across both
processes. Always reap the child. Graceful replacement and worker loss have
separate suites.

[Journal fixtures](fixtures/journal-primitives/) use child processes for loss
before acceptance or after recovery permission. Local stops after acceptance
test reopening only. Before copying a crashed SQLite database, reopen and close
it to flush committed WAL entries. Give each policy case its own copy.
