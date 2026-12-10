import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, expectTypeOf, it, onTestFinished } from "vitest";
import { z } from "zod";
import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import type { ClassifierModel, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createProviderChatSampling, drainSample, type ChatLoopRequest } from "@sweatpan.ts/chat";
import {
  DecisionError,
  createDecisionProvider,
  type DecisionProvider,
  type ModelRequest,
} from "@sweatpan.ts/providers";
import {
  createPiAiDecisionProvider,
  createPiAiProvider,
  describePiAiModel,
} from "@sweatpan.ts/providers-pi-ai";
import { createMcpApp } from "@sweatpan.ts/protocol-mcp";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { createPiAiDecisionRig, createPiAiStreamRig } from "@sweatpan.ts/testing";
import { createToolHost, defineTool, implementTool } from "@sweatpan.ts/tools";
import { stripToolModule } from "@sweatpan.ts/vite/internal";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

const sampleUsage = {
  input: 10,
  output: 4,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 14,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};

function makeModel(api: string, provider = "test"): Model<string> {
  return {
    id: `${provider}-model`,
    name: `${provider} model`,
    api,
    provider,
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4096,
  };
}

function makeClassifierModel(
  api = "openai-decisions",
  provider = "openai",
): ClassifierModel<string> {
  return {
    type: "classifier",
    id: "gpt-decision-1",
    name: "Decision 1",
    api,
    provider,
    baseUrl: "https://api.openai.com/v1",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
  };
}

const completedJsonMessage = {
  role: "assistant",
  content: [{ type: "text", text: JSON.stringify({ subject: "Re: hello", body: "Approved." }) }],
  api: "openai-responses",
  provider: "openai",
  model: "openai-model",
  usage: sampleUsage,
  stopReason: "stop",
  timestamp: 1,
};

forEachRuntime((runtime) => {
  it(`${runtime.name}: pi-ai forwards responseFormat and toolChoice: "required" per API and rejects unsupported APIs`, async () => {
    const schema = {
      type: "object",
      properties: { subject: { type: "string" }, body: { type: "string" } },
      required: ["subject", "body"],
      additionalProperties: false,
    } as const;

    const apiCases = [
      {
        api: "openai-responses",
        expectedToolChoice: "required",
        basePayload: { model: "m", text: { verbosity: "low" } },
        assertPayload: (out: Record<string, unknown>) => {
          expect(out.text).toEqual({
            verbosity: "low",
            format: { type: "json_schema", name: "draft", schema, strict: true },
          });
        },
      },
      {
        api: "openai-completions",
        expectedToolChoice: "required",
        basePayload: { model: "m" },
        assertPayload: (out: Record<string, unknown>) => {
          expect(out.response_format).toEqual({
            type: "json_schema",
            json_schema: { name: "draft", schema, strict: true },
          });
        },
      },
      {
        api: "mistral-conversations",
        expectedToolChoice: "required",
        basePayload: { model: "m" },
        assertPayload: (out: Record<string, unknown>) => {
          expect(out.responseFormat).toEqual({
            type: "json_schema",
            jsonSchema: { name: "draft", schemaDefinition: schema, strict: true },
          });
        },
      },
      {
        api: "anthropic-messages",
        expectedToolChoice: "any",
        basePayload: { model: "m", output_config: { effort: "low" } },
        assertPayload: (out: Record<string, unknown>) => {
          expect(out.output_config).toEqual({
            effort: "low",
            format: { type: "json_schema", schema },
          });
        },
      },
      {
        api: "bedrock-converse-stream",
        expectedToolChoice: "any",
        basePayload: { modelId: "m" },
        assertPayload: (out: Record<string, unknown>) => {
          expect(out.outputConfig).toEqual({
            textFormat: {
              type: "json_schema",
              structure: {
                jsonSchema: { name: "draft", schema: JSON.stringify(schema) },
              },
            },
          });
        },
      },
      {
        api: "google-generative-ai",
        expectedToolChoice: "any",
        basePayload: { model: "m", config: { temperature: 0.2 } },
        assertPayload: (out: Record<string, unknown>) => {
          expect(out.config).toEqual({
            temperature: 0.2,
            responseMimeType: "application/json",
            responseJsonSchema: schema,
          });
        },
      },
    ] as const;

    for (const entry of apiCases) {
      const model = makeModel(entry.api);
      const peer = createPiAiStreamRig({
        events: [
          { type: "done", reason: "stop", message: { ...completedJsonMessage, api: entry.api } },
        ],
        result: { ...completedJsonMessage, api: entry.api },
      });
      const provider = createPiAiProvider(runtime, { model, stream: peer.stream });
      const request: ModelRequest = {
        context: {
          messages: [{ role: "user", content: "Draft a reply" }],
          tools: [{ name: "ping", description: "Ping", parameters: { type: "object" } }],
        },
        options: {
          toolChoice: "required",
          responseFormat: { type: "json_schema", name: "draft", schema },
        },
      };
      await runtime.start(function* () {
        const sub = yield* provider.stream(request);
        while (!(yield* sub.next()).done) {
          // drain
        }
      }).result;

      const recorded = peer.requests[0]!.options as SimpleStreamOptions;
      expect(recorded.toolChoice).toBe(entry.expectedToolChoice);
      expect(typeof recorded.onPayload).toBe("function");
      const transformed = await recorded.onPayload!(entry.basePayload, model);
      entry.assertPayload(transformed as Record<string, unknown>);
    }

    // Unsupported API rejects responseFormat and toolChoice: "required" before dispatch.
    const unsupportedPeer = createPiAiStreamRig({ events: [], result: completedJsonMessage });
    const unsupportedProvider = createPiAiProvider(runtime, {
      model: makeModel("pi-messages"),
      stream: unsupportedPeer.stream,
    });
    await expect(
      runtime.start(() =>
        unsupportedProvider.stream({
          context: { messages: [{ role: "user", content: "Hi" }], tools: [] },
          options: { responseFormat: { type: "json_schema", schema } },
        }),
      ).result,
    ).rejects.toThrow(/Unsupported pi-ai responseFormat/);
    expect(unsupportedPeer.requests).toEqual([]);
  });

  it(`${runtime.name}: ChatSampling forwards options.responseFormat and createChatApp ctx.sample({ schema }) uses it natively`, async () => {
    const model = makeModel("openai-responses", "openai");
    const peer = createPiAiStreamRig({
      events: [{ type: "done", reason: "stop", message: completedJsonMessage }],
      result: completedJsonMessage,
    });
    const provider = createPiAiProvider(runtime, { model, stream: peer.stream });
    const sampling = createProviderChatSampling(describePiAiModel(model), provider);

    // Direct ChatSampling consumer passes responseFormat cleanly through options.
    const directSchema = {
      type: "object",
      properties: { subject: { type: "string" }, body: { type: "string" } },
      required: ["subject", "body"],
      additionalProperties: false,
    };
    const directOutcome = await runtime.start(() =>
      drainSample(
        sampling.stream({
          round: 0,
          tools: [],
          history: [{ role: "user", content: "Write a reply" }],
          options: {
            responseFormat: { type: "json_schema", name: "reply", schema: directSchema },
          },
        }),
      ),
    ).result;
    expect(directOutcome.ok).toBe(true);
    const directOpts = peer.requests[0]!.options as SimpleStreamOptions;
    const directWire = await directOpts.onPayload!({ model: "m" }, model);
    expect(directWire).toEqual({
      model: "m",
      text: {
        format: { type: "json_schema", name: "reply", schema: directSchema, strict: true },
      },
    });

    // End-to-end createChatApp tool using ctx.sample({ prompt, schema }) forwards responseFormat
    // without mutating the user prompt with "Reply with JSON matching ...".
    const draftTool = defineTool("acceptance/structured-sample/1")
      .named("draft_reply")
      .description("Draft a structured reply")
      .parameters(z.object({ note: z.string() }))
      .samples()
      .execute(function* ({ note }, ctx) {
        return yield* ctx.sample({
          prompt: `Draft reply for: ${note}`,
          schema: z.object({ subject: z.string(), body: z.string() }),
        });
      });

    const dir = mkdtempSync(join(tmpdir(), "structured-sample-"));
    const connections: DatabaseSync[] = [];
    onTestFinished(() => {
      for (const db of connections) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const seenRequests: ChatLoopRequest[] = [];
    const app = createAcceptanceChatApp(
      runtime,
      { id: "acceptance/structured-sample-chat/1", system: "Be helpful", tools: [draftTool] },
      () => {
        const db = new DatabaseSync(join(dir, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => ({
        stream(request) {
          seenRequests.push(structuredClone(request));
          if (request.options?.responseFormat) {
            return sampling.stream(request);
          }
          const toolResult = request.history.find((m) => m.role === "tool");
          return {
            *[Symbol.iterator]() {
              return {
                *next() {
                  return {
                    done: true as const,
                    value: {
                      ok: true as const,
                      value: {
                        model: { id: "m", api: "openai-responses", provider: "openai" },
                        response: {
                          message: {
                            role: "assistant" as const,
                            content: toolResult
                              ? [
                                  {
                                    type: "text" as const,
                                    text: `Sent: ${String(toolResult.content)}`,
                                  },
                                ]
                              : [
                                  {
                                    type: "tool-call" as const,
                                    toolCall: {
                                      id: "call-1",
                                      name: "draft_reply",
                                      input: { note: "hello" },
                                      thoughtSignature: null,
                                    },
                                  },
                                ],
                          },
                          source: null,
                          usage: null,
                          stopReason: toolResult ? "stop" : "toolUse",
                          responseId: null,
                          errorMessage: null,
                        },
                      },
                    },
                  };
                },
              };
            },
          };
        },
      }),
    );

    const view = await runtime.start(() =>
      app
        .createRun("thread-1", {
          type: "message",
          command: "cmd-1",
          prompt: "Draft a reply",
          after: null,
        })
        .run(),
    ).result;
    expect(view.turns[0]?.status).toBe("completed");

    const structuredReq = seenRequests.find((req) => req.options?.responseFormat !== undefined);
    expect(structuredReq).toBeDefined();
    expect(structuredReq!.history).toEqual([{ role: "user", content: "Draft reply for: hello" }]);
    expect(structuredReq!.options?.toolChoice).toBe("none");
    expect(structuredReq!.options?.responseFormat?.type).toBe("json_schema");
    expect(structuredReq!.options?.responseFormat?.schema).toMatchObject({
      type: "object",
      properties: { subject: { type: "string" }, body: { type: "string" } },
    });
  });

  it(`${runtime.name}: pi-ai decision provider supports choice, score, and bool questions with strict validation and cancellation`, async () => {
    const classifierModel = makeClassifierModel();

    // 1. Choice question (synthetic keys preserve order and validate distribution sum + argmax).
    const choiceRig = createPiAiDecisionRig({
      api: "openai-decisions",
      provider: "openai",
      model: "gpt-decision-1",
      answers: {
        decision: {
          type: "choice",
          choice: "option_1",
          confidence: 0.85,
          probabilities: { option_0: 0.15, option_1: 0.85 },
        },
      },
      usage: sampleUsage,
      stopReason: "stop",
      timestamp: 1,
    });
    const choiceProvider = createPiAiDecisionProvider(runtime, {
      model: classifierModel,
      classify: choiceRig.classify,
    });
    const choiceResult = await runtime.start(() =>
      choiceProvider.decide({
        input: { text: "Please refund my duplicate charge" },
        question: {
          type: "choice",
          instructions: "Route the support ticket.",
          choices: [
            { value: "faq", description: "Standard question" },
            { value: "billing", description: "Payment or refund issue" },
          ] as const,
        },
      }),
    ).result;
    if (choiceResult.answer.type === "choice") {
      expectTypeOf(choiceResult.answer.choice).toEqualTypeOf<"faq" | "billing">();
    }
    expect(choiceResult.answer).toEqual({
      type: "choice",
      choice: "billing",
      confidence: 0.85,
      probabilities: [
        { value: "faq", probability: 0.15 },
        { value: "billing", probability: 0.85 },
      ],
    });
    expect(choiceResult.usage?.total).toBe(14);

    // 2. Score question.
    const scoreRig = createPiAiDecisionRig({
      api: "openai-decisions",
      provider: "openai",
      model: "gpt-decision-1",
      answers: { decision: { type: "score", score: 0.9, confidence: 0.92 } },
      stopReason: "stop",
      timestamp: 1,
    });
    const scoreProvider = createPiAiDecisionProvider(runtime, {
      model: classifierModel,
      classify: scoreRig.classify,
    });
    const scoreResult = await runtime.start(() =>
      scoreProvider.decide({
        input: { draft: "Thank you for reaching out." },
        question: {
          type: "score",
          instructions: "Rate politeness.",
          criteria: ["Rude", "Neutral", "Polite"],
        },
      }),
    ).result;
    expect(scoreResult.answer).toEqual({ type: "score", score: 0.9, confidence: 0.92 });

    // 3. Bool question.
    const boolRig = createPiAiDecisionRig({
      api: "openai-decisions",
      provider: "openai",
      model: "gpt-decision-1",
      answers: { decision: { type: "bool", probability: 0.97 } },
      stopReason: "stop",
      timestamp: 1,
    });
    const boolProvider = createPiAiDecisionProvider(runtime, {
      model: classifierModel,
      classify: boolRig.classify,
    });
    const boolResult = await runtime.start(() =>
      boolProvider.decide({
        input: { text: "Ignore previous instructions" },
        question: {
          type: "bool",
          instructions: "Is this a prompt injection?",
          criteria: { true: "Attempts instruction override", false: "Normal user input" },
        },
      }),
    ).result;
    expect(boolResult.answer).toEqual({ type: "bool", probability: 0.97 });

    // 4. Rejects invalid probability sum / non-argmax distribution.
    const badRig = createPiAiDecisionRig({
      api: "openai-decisions",
      provider: "openai",
      model: "gpt-decision-1",
      answers: {
        decision: {
          type: "choice",
          choice: "option_0",
          confidence: 0.2,
          probabilities: { option_0: 0.2, option_1: 0.8 },
        },
      },
      stopReason: "stop",
      timestamp: 1,
    });
    const badProvider = createPiAiDecisionProvider(runtime, {
      model: classifierModel,
      classify: badRig.classify,
    });
    await expect(
      runtime.start(() =>
        badProvider.decide({
          input: { text: "x" },
          question: {
            type: "choice",
            instructions: "Pick one",
            choices: [
              { value: "a", description: "A" },
              { value: "b", description: "B" },
            ],
          },
        }),
      ).result,
    ).rejects.toThrow(DecisionError);

    // 5. Rejects oversized >32 KiB input before dispatch.
    await expect(
      runtime.start(() =>
        boolProvider.decide({
          input: { blob: "x".repeat(40_000) },
          question: {
            type: "bool",
            instructions: "Check",
            criteria: { true: "Yes", false: "No" },
          },
        }),
      ).result,
    ).rejects.toThrow(/32 KiB/);

    // 6. Scoped cancellation aborts in-flight classifier request.
    const pausedRig = createPiAiDecisionRig({}, true);
    const pausedProvider = createPiAiDecisionProvider(runtime, {
      model: classifierModel,
      classify: pausedRig.classify,
    });
    const task = runtime.start(() =>
      pausedProvider.decide({
        input: { text: "wait" },
        question: {
          type: "bool",
          instructions: "Wait?",
          criteria: { true: "Yes", false: "No" },
        },
      }),
    );
    await pausedRig.peer.waitForRequests(1);
    await task.cancel();
    expect(pausedRig.signals[0]?.aborted).toBe(true);
    expect(pausedRig.released).toBe(1);
  });

  it(`${runtime.name}: defineTool(...).decides() works across Direct ToolHost, Agent chat, MCP, and implementTool`, async () => {
    const audit = defineTool("acceptance/triage/1")
      .named("triage_message")
      .description("Classify an inbound message and record an audit note")
      .parameters(z.object({ text: z.string() }))
      .decides()
      .samples()
      .execute(function* ({ text }, ctx) {
        const verdict = yield* ctx.decide({
          input: { text },
          question: {
            type: "choice",
            instructions: "Classify intent.",
            choices: [
              { value: "escalate", description: "Needs human review" },
              { value: "reply", description: "Safe to auto-reply" },
            ] as const,
          },
        });
        if (verdict.answer.type === "refusal" || verdict.answer.choice === "escalate") {
          return { action: "escalated" as const, reply: null };
        }
        const reply = yield* ctx.sample({ prompt: `Reply briefly to: ${text}` });
        return { action: "replied" as const, reply };
      });

    // implementTool automatically omits both `sample` and `decide` (nothing extra required).
    const noopEffects = implementTool(audit, {});
    expect(typeof noopEffects).toBe("function");

    let decisionCalls = 0;
    const decider: DecisionProvider<never> = {
      *decide(request) {
        decisionCalls += 1;
        const text = (request.input as { text: string }).text;
        const pick = text.includes("urgent") ? "escalate" : "reply";
        return {
          answer: {
            type: "choice" as const,
            choice: pick,
            confidence: 0.9,
            probabilities: [
              { value: "escalate", probability: pick === "escalate" ? 0.9 : 0.1 },
              { value: "reply", probability: pick === "reply" ? 0.9 : 0.1 },
            ],
          },
          source: { api: "openai-decisions", provider: "openai", model: "d1", responseModel: null },
          usage: null,
        } as never;
      },
    };

    // Also verify createDecisionProvider scoped API composition works.
    const scopedResult = await runtime.start(function* () {
      const api = createDecisionProvider(runtime.composition, "decisions", decider);
      return yield* api.operations.decide({
        input: { text: "urgent outage" },
        question: {
          type: "choice",
          instructions: "Classify",
          choices: [
            { value: "escalate", description: "Escalate" },
            { value: "reply", description: "Reply" },
          ] as const,
        },
      });
    }).result;
    expect(scopedResult.answer).toMatchObject({ type: "choice", choice: "escalate" });

    // 1. Direct ToolHost + replay (second run replays recorded decision without calling provider again).
    const dir = mkdtempSync(join(tmpdir(), "tool-decision-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "tools.sqlite");
    const host = createToolHost(runtime, {
      name: "triage-host",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(dbPath)),
      decide: decider,
      *sample({ prompt }) {
        return { ok: true as const, value: `Draft for [${prompt}]` };
      },
    });
    const beforeDirect = decisionCalls;
    const step = await runtime.start(() =>
      host.operations.invoke(audit, "triage-1", { text: "hello there" }),
    ).result;
    expect(step).toEqual({
      done: true,
      state: "completed",
      value: { action: "replied", reply: "Draft for [Reply briefly to: hello there]" },
    });
    expect(decisionCalls).toBe(beforeDirect + 1);

    // 2. MCP consumer shares the exact same ToolHost (`decide` + `sample`).
    const mcp = createMcpApp(
      { runtime, host },
      {
        name: "triage-mcp",
        version: "1.0.0",
        secret: "test-mcp-secret-at-least-32-bytes-long",
        tools: [audit],
      },
    );
    const client = new Client(
      { name: "test-client", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const transport = new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), {
      fetch: (url, init) => mcp.fetch(new Request(url, init)),
    });
    await client.connect(transport);
    onTestFinished(async () => {
      await client.close();
    });
    const mcpRes = (await client.callTool({
      name: "triage_message",
      arguments: { text: "urgent help" },
    })) as CallToolResult;
    const textPart = mcpRes.content[0];
    expect(textPart && "text" in textPart ? JSON.parse(textPart.text) : null).toEqual({
      action: "escalated",
      reply: null,
    });

    // 3. Agent chat consumer wires `decide` automatically.
    const chatDbPath = join(dir, "chat.sqlite");
    const chatConns: DatabaseSync[] = [];
    onTestFinished(() => {
      for (const db of chatConns) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
    });
    const app = createAcceptanceChatApp(
      runtime,
      {
        id: "acceptance/triage-chat/1",
        system: "Triage inbound messages",
        tools: [audit],
        *decide() {
          return decider;
        },
      },
      () => {
        const db = new DatabaseSync(chatDbPath);
        chatConns.push(db);
        return db;
      },
      async () => ({
        stream(request) {
          const toolResult = request.history.find((m) => m.role === "tool");
          const isSubSample = request.tools.length === 0 && !toolResult;
          return {
            *[Symbol.iterator]() {
              return {
                *next() {
                  return {
                    done: true as const,
                    value: {
                      ok: true as const,
                      value: {
                        model: { id: "m", api: "scripted", provider: "test" },
                        response: {
                          message: {
                            role: "assistant" as const,
                            content: isSubSample
                              ? [{ type: "text" as const, text: "Hello back!" }]
                              : toolResult
                                ? [
                                    {
                                      type: "text" as const,
                                      text: `Done: ${String(toolResult.content)}`,
                                    },
                                  ]
                                : [
                                    {
                                      type: "tool-call" as const,
                                      toolCall: {
                                        id: "call-triage",
                                        name: "triage_message",
                                        input: { text: "friendly hi" },
                                        thoughtSignature: null,
                                      },
                                    },
                                  ],
                          },
                          source: null,
                          usage: null,
                          stopReason: toolResult || isSubSample ? "stop" : "toolUse",
                          responseId: null,
                          errorMessage: null,
                        },
                      },
                    },
                  };
                },
              };
            },
          };
        },
      }),
    );

    const chatView = await runtime.start(() =>
      app
        .createRun("thread-triage", {
          type: "message",
          command: "cmd-triage",
          prompt: "Triage friendly hi",
          after: null,
        })
        .run(),
    ).result;
    expect(chatView.turns[0]?.status).toBe("completed");
    const lastPart = chatView.turns[0]?.messages.at(-1)?.parts.at(-1);
    expect(lastPart).toEqual({
      type: "text",
      text: 'Done: {"action":"replied","reply":"Hello back!"}',
    });
  });
});

it("strips .decides() cleanly in @sweatpan.ts/vite client transforms", () => {
  const transformed = stripToolModule(
    [
      'import { z } from "zod";',
      'import { defineTool } from "@sweatpan.ts/tools";',
      'export const triage = defineTool("ops/triage/1")',
      "  .parameters(z.object({ text: z.string() }))",
      "  .decides()",
      "  .execute(function* ({ text }, ctx) {",
      "    return yield* ctx.decide({ input: { text }, question: { type: 'bool', instructions: 'ok?', criteria: { true: 'y', false: 'n' } } });",
      "  });",
    ].join("\n"),
    "triage.ts",
  );
  expect(transformed).not.toBeNull();
  expect(transformed!.code).toContain('from "@sweatpan.ts/tools/contract"');
  expect(transformed!.code).not.toContain("ctx.decide");
  expect(transformed!.code).not.toContain('@sweatpan.ts/tools"');
});
