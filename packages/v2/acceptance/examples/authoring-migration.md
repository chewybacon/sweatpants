# Authoring migration: consumer baseline

Direct: the standalone card route supplied its own SQLite journal constructor and cleanup. Share that binding with the direct playTtt journey. Keep actual playTtt and its browser-safe contract unchanged. Agent: plain-chat selects playTtt; node-worker-chat exercises it with the real agent assembly. Browser: ttt-ui binds pickMove; card-ui changes the renderer without changing recovery. MCP: apps/yo-mcp/src/server.ts is earlier-SDK precedent only. The v2 MCP journey is `__tests__/applications/mcp-play-ttt.acceptance.test.ts`: the real client lists and invokes the same game, answers exact elicitation targets, and never installs a model. See `protocol-mcp/README.md` for supported clients and authentication responsibilities.

Inventory of named source imports and re-exports at the first migration slice; retained consumer contracts need a real home before deleting a barrel. Treat internalization as a migration task, not permission to break existing consumers mid-slice.

### @sweatpan.ts/chat

| Export                       | Representative direct consumer                                                          | Planned disposition                                         |
| ---------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `ModelSelection`             | `packages/v2/acceptance/__tests__/applications/chat-provider.acceptance.test.ts`        | move with model/agent policy                                |
| `ChatHistoryMessage`         | `packages/v2/agent/src/chat-program.ts`                                                 | move with model/agent policy                                |
| `ChatInferenceOptions`       | `packages/v2/acceptance/__tests__/applications/chat-context.acceptance.test.ts`         | move with model/agent policy                                |
| `ChatInference`              | `packages/v2/acceptance/__tests__/applications/chat-compaction.acceptance.test.ts`      | move with model/agent policy                                |
| `ChatContext`                | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatCompactionRequest`      | `packages/v2/acceptance/__tests__/applications/chat-compaction.acceptance.test.ts`      | move with model/agent policy                                |
| `createProviderChatSampling` | `packages/v2/agent/src/node.ts`                                                         | move with model/agent policy                                |
| `drainSample`                | `packages/v2/agent/src/index.ts`                                                        | move with model/agent policy                                |
| `sampleText`                 | `packages/v2/agent/src/index.ts`                                                        | move with model/agent policy                                |
| `singleSampleStream`         | `packages/v2/acceptance/__tests__/applications/ag-ui-interactions.acceptance.test.ts`   | move with model/agent policy                                |
| `prepareChatInference`       | `packages/v2/acceptance/__tests__/applications/agent-tool-authoring.acceptance.test.ts` | move with model/agent policy                                |
| `prepareChatCompaction`      | `packages/v2/acceptance/__tests__/applications/chat-compaction.acceptance.test.ts`      | move with model/agent policy                                |
| `applyChatCompaction`        | `packages/v2/acceptance/__tests__/applications/chat-compaction.acceptance.test.ts`      | move with model/agent policy                                |
| `createChatContext`          | `packages/v2/acceptance/__tests__/applications/chat-context.acceptance.test.ts`         | move with model/agent policy                                |
| `createChatModel`            | `packages/v2/acceptance/__tests__/applications/chat-loop.acceptance.test.ts`            | move with model/agent policy                                |
| `createChatSampling`         | `packages/v2/acceptance/__tests__/applications/chat-loop.acceptance.test.ts`            | move with model/agent policy                                |
| `runChat`                    | `packages/v2/agent/src/recorded-program.ts`                                             | move with model/agent policy                                |
| `streamChat`                 | `packages/v2/acceptance/__tests__/applications/chat-loop.acceptance.test.ts`            | move with model/agent policy                                |
| `ChatLoopEvent`              | `packages/v2/acceptance/__tests__/applications/chat-loop.acceptance.test.ts`            | move with model/agent policy                                |
| `ChatLoopTool`               | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatToolResult`             | `packages/v2/agent/src/contracts.ts`                                                    | move with model/agent policy                                |
| `ChatLoopRequest`            | `packages/v2/agent/src/recorded-history.ts`                                             | move with model/agent policy                                |
| `ChatLoopSample`             | `packages/v2/agent/src/contracts.ts`                                                    | move with model/agent policy                                |
| `ChatLoopOptions`            | `packages/v2/acceptance/__tests__/applications/chat-loop.acceptance.test.ts`            | move with model/agent policy                                |
| `ChatStreamOptions`          | `packages/v2/acceptance/__tests__/execution/chat.typecheck.ts`                          | move with model/agent policy                                |
| `ChatLoopResult`             | `packages/v2/agent/src/chat-program.ts`                                                 | move with model/agent policy                                |
| `ChatModel`                  | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatSampling`               | `packages/v2/agent/src/chat-app.ts`                                                     | move with model/agent policy                                |
| `ChatSamplingDriver`         | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatSamplingError`          | `packages/v2/acceptance/__tests__/applications/chat-loop.acceptance.test.ts`            | move with model/agent policy                                |
| `limitChatRounds`            | `packages/v2/agent/src/index.ts`                                                        | move with model/agent policy                                |
| `chatCommand`                | `packages/v2/agent/src/http-handlers.ts`                                                | move with native read/command contract                      |
| `chatInteractionPartView`    | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `chatQuestionView`           | `packages/v2/acceptance/__tests__/applications/chat-app-assembly.acceptance.test.ts`    | move with native read/command contract                      |
| `chatToolChildView`          | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `chatToolInvocationView`     | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `chatToolPartView`           | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `chatTurnPartView`           | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `chatTurnView`               | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `chatView`                   | `packages/v2/acceptance/__tests__/applications/ag-ui-interactions.acceptance.test.ts`   | move with native read/command contract                      |
| `decodeNativeChatEvent`      | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `iterateChatPartQuestions`   | `packages/v2/acceptance/__tests__/applications/ag-ui-interactions.acceptance.test.ts`   | move with native read/command contract                      |
| `ChatCommand`                | `packages/v2/agent/src/contracts.ts`                                                    | move with native read/command contract                      |
| `ChatEventDecoder`           | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatInteractionPartView`    | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatQuestionView`           | `packages/v2/agent/src/chat-turn-view.ts`                                               | move with native read/command contract                      |
| `ChatResolutionGrant`        | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatRunEvent`               | `packages/v2/agent/src/contracts.ts`                                                    | move with native read/command contract                      |
| `ChatSampleDelta`            | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatSampleDeltaSink`        | `packages/v2/agent/src/contracts.ts`                                                    | move with native read/command contract                      |
| `ChatStreamUpdate`           | no named import found                                                                   | remove public export unless a fixture demonstrates a caller |
| `ChatToolChildView`          | `packages/v2/agent/src/chat-turn-view.ts`                                               | move with native read/command contract                      |
| `ChatToolInvocationView`     | `packages/v2/agent/src/chat-turn-view.ts`                                               | move with native read/command contract                      |
| `ChatToolPartView`           | `packages/v2/agent/src/chat-turn-view.ts`                                               | move with native read/command contract                      |
| `ChatTurnPartView`           | `packages/v2/agent/src/chat-turn-view.ts`                                               | move with native read/command contract                      |
| `ChatTurnView`               | `packages/v2/agent/src/chat-turn-view.ts`                                               | move with native read/command contract                      |
| `ChatView`                   | `packages/v2/agent/src/contracts.ts`                                                    | move with native read/command contract                      |

### @sweatpan.ts/chat/wire

| Export                     | Representative direct consumer                | Planned disposition                                         |
| -------------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| `ChatCommand`              | `packages/v2/chat-client/src/contracts.ts`    | move with native read/command contract                      |
| `ChatEventDecoder`         | `packages/v2/chat-client/src/contracts.ts`    | move with native read/command contract                      |
| `ChatInteractionPartView`  | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `ChatQuestionView`         | `packages/v2/chat-client/src/http-client.ts`  | move with native read/command contract                      |
| `ChatResolutionGrant`      | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `ChatRunEvent`             | `packages/v2/protocol-ag-ui/src/events.ts`    | move with native read/command contract                      |
| `ChatSampleDelta`          | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `ChatSampleDeltaSink`      | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `ChatStreamUpdate`         | `packages/v2/protocol-ag-ui/src/events.ts`    | move with native read/command contract                      |
| `ChatToolChildView`        | `packages/v2/chat-client/src/http-client.ts`  | move with native read/command contract                      |
| `ChatToolInvocationView`   | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `ChatToolPartView`         | `packages/v2/chat-client/src/http-client.ts`  | move with native read/command contract                      |
| `ChatTurnPartView`         | `packages/v2/chat-client/src/http-client.ts`  | move with native read/command contract                      |
| `ChatTurnView`             | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `ChatView`                 | `packages/v2/protocol-ag-ui/src/contracts.ts` | move with native read/command contract                      |
| `chatCommand`              | `packages/v2/chat-client/src/http-client.ts`  | move with native read/command contract                      |
| `chatQuestionView`         | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `chatToolInvocationView`   | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `chatInteractionPartView`  | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `chatToolPartView`         | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `chatToolChildView`        | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `chatTurnPartView`         | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `chatTurnView`             | no named import found                         | remove public export unless a fixture demonstrates a caller |
| `chatView`                 | `packages/v2/chat-client/src/http-client.ts`  | move with native read/command contract                      |
| `iterateChatPartQuestions` | `packages/v2/protocol-ag-ui/src/events.ts`    | move with native read/command contract                      |
| `decodeNativeChatEvent`    | `packages/v2/chat-client/src/http-client.ts`  | move with native read/command contract                      |

### @sweatpan.ts/chat-host (retired)

The package is deleted; no alias remains. Recorded-chat assembly moved into `@sweatpan.ts/agent`
(`recorded-*.ts`, `chat-*.ts`, `batch-admission.ts`). The conversation store contract moved to
`@sweatpan.ts/chat` so `storage-sqlite` implements it without an agent → storage-sqlite → agent cycle.
The `chat-host` Standard Schema vendor label became `agent`; no journal identity changed.

| Export                       | Consumer at retirement                                                           | Applied disposition                |
| ---------------------------- | -------------------------------------------------------------------------------- | ---------------------------------- |
| `createChatExecution`        | `packages/v2/acceptance/__tests__/applications/chat-provider.acceptance.test.ts` | moved: `@sweatpan.ts/agent`        |
| `ChatAnswerValidationError`  | `packages/v2/acceptance/__tests__/applications/chat-provider.acceptance.test.ts` | moved: `@sweatpan.ts/agent`        |
| `createChatToolBinding`      | `packages/v2/agent/src/define-agent.ts`, acceptance tests and examples           | moved: `@sweatpan.ts/agent`        |
| `defineChatProgram`          | `packages/v2/agent/src/chat-program.ts`, acceptance tests and examples           | moved: `@sweatpan.ts/agent`        |
| `ChatToolRejection`          | none                                                                             | internal to agent                  |
| `ChatGuestInput`             | `packages/v2/agent/src/worker.ts`                                                | internal to agent                  |
| `ChatProgram`                | `packages/v2/acceptance/examples/flight-chat.ts` (inferred export type)          | moved: `@sweatpan.ts/agent` (type) |
| `ChatProgramOptions`         | none                                                                             | internal to agent                  |
| `ChatProgramBinding`         | `packages/v2/acceptance/__tests__/execution/recorded-chat.typecheck.ts`          | moved: `@sweatpan.ts/agent` (type) |
| `ChatOwnedJournal`           | `packages/v2/agent/src/contracts.ts`, store contract                             | moved: `@sweatpan.ts/chat` (type)  |
| `ChatExecution`              | `packages/v2/acceptance/examples/flight-conversation-view.ts`                    | moved: `@sweatpan.ts/agent` (type) |
| `ChatExecutionOptions`       | none                                                                             | internal to agent                  |
| `ChatToolBinding`            | `packages/v2/acceptance/examples/chat-prototype/code-mode.ts`                    | moved: `@sweatpan.ts/agent` (type) |
| `ChatToolBindingOptions`     | none                                                                             | internal to agent                  |
| `ChatRecoveryFactory`        | acceptance tests and `packages/v2/acceptance/examples/file-chat.ts`              | moved: `@sweatpan.ts/agent` (type) |
| `RecordedChatExecution`      | `packages/v2/acceptance/examples/file-chat.ts` (inferred export type)            | moved: `@sweatpan.ts/agent` (type) |
| `RecordedChatSample`         | none                                                                             | internal to agent                  |
| `RecordedChatRecord`         | none                                                                             | internal to agent                  |
| `ChatHistorySource`          | none                                                                             | internal to agent                  |
| `createChatConversation`     | `packages/v2/agent/src/chat-app.ts`, `chat-conversation.acceptance.test.ts`      | moved: `@sweatpan.ts/agent`        |
| `createChatRun`              | `packages/v2/agent/src/chat-app.ts`, run/adapter acceptance tests                | moved: `@sweatpan.ts/agent`        |
| `DEFAULT_CHAT_ERROR_MESSAGE` | `packages/v2/agent/src/index.ts`                                                 | moved: `@sweatpan.ts/agent`        |
| `readChatTurnView`           | `packages/v2/agent/src/chat-conversation.ts` only                                | internal to agent                  |
| `ChatConversationTurnRecord` | `packages/v2/storage-sqlite/src/conversation.ts`                                 | moved: `@sweatpan.ts/chat` (type)  |
| `ChatConversationStore`      | `packages/v2/storage-sqlite/src/conversation.ts`, `chat-conversation` test       | moved: `@sweatpan.ts/chat` (type)  |
| `ChatConversationMethods`    | none                                                                             | internal to agent                  |
| `ChatConversation`           | `packages/v2/agent/src/contracts.ts`                                             | internal to agent                  |
| `ChatConversationOptions`    | none                                                                             | internal to agent                  |
| `ChatRun`                    | `packages/v2/agent/src/contracts.ts`                                             | internal to agent                  |
| `ChatRunOptions`             | none                                                                             | internal to agent                  |
| `ReadChatTurnViewOptions`    | none                                                                             | internal to agent                  |

## Direct invocation: before and after

Before, each caller built a per-tool application and supplied storage, matching and,
in the standalone route, a history scan to build its question view:

```ts
const app = createToolApplication(runtime, pickCard, {
  name: "cards",
  matches: isDeepStrictEqual,
  *open(execution) {
    // open DatabaseSync, register close, createSqliteJournalStore({ id, program, ... })
  },
  configure: installCardDeck,
});
// standalone/server.ts then reopened the journal and paged history.read() for questions.
```

After, one composition site configures storage and effects; any tool is passed per command
(`apps/yo-chat-v2/src/server/card-handlers.ts`, `__tests__/applications/direct-game`):

```ts
const tools = createToolHost(runtime, {
  name: "cards",
  storage: sqliteToolStorage(runtime, openDatabase),
  configure: installCardDeck,
}).operations;
function* play() {
  // invoke/run return an InvocationStep; waits carry { target, key, grant, request }.
  const step = yield* tools.invoke(playTtt, "friday", {});
  // A later caller with the same store: no journal access, no history scan.
  const seen = yield* tools.read(playTtt, "friday"); // interaction.grant, interactionHistory[]
  if (seen?.interaction?.state === "waiting") {
    yield* tools.respond(playTtt, "friday", {
      grant: seen.interaction.grant,
      outcome: { ok: true, value: { position: 4 } },
    });
    return yield* tools.run(playTtt, "friday");
  }
  return step;
}
```

Removed: `createToolApplication` and its `ToolApplication*` types, `server/pick-card.ts`
(`cardApplicationOptions`) and the standalone route's journal scan. The second consumer,
`examples/pick-move/local.ts`, drives every referee program through one host. Scoped
operations, acceptance/advancement separation and per-command storage ownership are
unchanged; there is no per-tool factory and no invocation iterator.
