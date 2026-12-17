# Travel playground

Use Node 24.22 or later. From the repository root, run:

```sh
pnpm --filter yo-workflow-v2 dev
```

Open **http://127.0.0.1:4178**. Choose **Run program**. Pick a flight and seat for each route. The program returns the ticket numbers in route order and a review decision. The demo does not use a model service, credentials or a payment provider.

To test recovery, stop the server at the second seat picker. Start it again and reload the page. The tab remembers the run ID. In another tab, paste the ID into **Run ID** and choose **Reopen**. Reopen reads the current run. **Resume** advances accepted work. **Run program** always starts a new run. **Retry delivery** reuses the exact unconfirmed request.

Try these programs to inspect the library:

```lua
return discover({query = "flight"})
```

```lua
return describe({names = {"book_flight", "summarize_trip"}})
```

The server uses `data/trips.sqlite`. Run only one local server against this file. The local route checks the host and browser origin. Do not expose the Vite server as a public service.

For the built application, run `pnpm --filter yo-workflow-v2... build` and then
`pnpm --filter yo-workflow-v2 start`. Serve only `dist/` to browsers. Keep
`server-dist/serve.js`, its paired `contracts.json` and production dependencies
on the server. The built server needs no checkout, TypeScript or Vite. Only
the development launcher uses the TypeScript project. Use the same build and
host revision when resuming a run. An incompatible build can identify an
earlier submission but cannot advance it.

## Simulation

`createTrips(database, { tickets: [] })` selects simulation on the host and captures each ticket in the supplied outbox. Keep the outbox across restarts. A script reads the same interactions as the browser and submits the original target, grant and wire outcome. It can leave a wait open. See `packages/v2/acceptance/__tests__/applications/programmable-environments.acceptance.test.ts` for the complete journey.

The host revision `demo-flights/1` identifies the demo bindings. Change it when a configuration or external service changes their behavior. See the [environment API](../../packages/v2/codemode/README.md).
