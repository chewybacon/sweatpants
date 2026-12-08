# @sweatpan.ts/protocol-mcp

Configure durable infrastructure at deployment, then choose which tools each app exposes. The Node preset creates the runtime and SQLite binding. It opens a connection only when a command needs it and joins cleanup when that command ends.

```ts
import { configureFramework, createNodeChatApp } from "@sweatpan.ts/agent/node";
import { createMcpApp } from "@sweatpan.ts/protocol-mcp";

const framework = configureFramework({ database: "data/games.sqlite", effects: installCardDeck });
const agent = createNodeChatApp(framework, {
  id: "games/1",
  model,
  system: "Play games.",
  tools: [pickCard, playTtt],
});
const mcp = createMcpApp(framework, {
  name: "cards",
  version: "1",
  secret,
  tools: [pickCard],
});
```

Both apps use the same runtime, SQLite path and effect binding. Only the agent offers tic-tac-toe. For an MCP-only deployment with no chat agent or model providers, import `configureFramework` from `@sweatpan.ts/agent/infrastructure` instead of `@sweatpan.ts/agent/node`. Secret and endpoint identity are MCP policy, not properties of the shared environment. A custom MCP assembly can pass a matching runtime and host instead. Serve each app separately and close it on shutdown.

Each `tools/call` admits a fresh execution. A declared elicitation — on the root tool or any declared child tool — becomes an MCP `input_required` result (protocol revision 2026-07-28). Stateless serving cannot send server-to-client requests, so 2025-era clients can list and call tools but receive an `isError` result at the first elicitation. Its HMAC-signed `requestState` names the execution, exact target (`execution` + `program`), and grant, and is bound to the caller's `authInfo.clientId`. A retry answers through the host's grant checks, then advances: a stale or conflicting reply is an `isError` result and adds nothing; a forged state is refused before delivery. Accepted answers live in tool storage, so any server instance with the same `secret` and storage can continue a call.

Elicitation replies on root and declared child tools must currently fit MCP's flat form vocabulary: an object of primitive fields, or a single primitive sent as `{ value }` (other shapes throw at `createMcpApp` startup; future lowering middleware or MCP capability negotiation may lift this restriction). Authentication and origin policy belong to the application.
