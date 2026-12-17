import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
  Client,
  ProtocolError,
  StreamableHTTPClientTransport,
  isInputRequiredResult,
  type CallToolResult,
  type ElicitRequest,
  type InputRequiredResult,
} from "@modelcontextprotocol/client";
import { defineEffect, reject } from "@sweatpan.ts/core";
import { createMcpApp, type McpApp } from "@sweatpan.ts/protocol-mcp";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { responsesServer } from "../../examples/openai-responses-server.ts";
import { configureFramework, createNodeChatApp } from "@sweatpan.ts/agent/node";
import { createToolHost, defineTool, unwrap, implementTool } from "@sweatpan.ts/tools";
import { playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

type Board = readonly ("X" | "O" | null)[];
interface Seen {
  readonly execution: string;
  readonly board: Board;
  readonly seat: "X" | "O";
}

const elicitation = z.object({
  execution: z.string(),
  key: z.literal("pickMove"),
  context: z.object({ board: z.array(z.enum(["X", "O"]).nullable()), seat: z.enum(["X", "O"]) }),
});

function seen(params: ElicitRequest["params"]): Seen {
  const { execution, context } = elicitation.parse(params._meta?.["sweatpan.ts/elicitation"]);
  return { execution, ...context };
}

function connect(app: () => McpApp, options: { autoFulfill: boolean; clientId?: string }) {
  const client = new Client(
    { name: "ttt-peer", version: "1.0.0" },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      inputRequired: { autoFulfill: options.autoFulfill },
    },
  );
  // Real client transport and wire encoding; only the socket is replaced by the app's fetch.
  // The serving route owns authentication and passes the verified principal through.
  const authInfo = options.clientId
    ? { token: options.clientId, clientId: options.clientId, scopes: [] }
    : undefined;
  const transport = new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), {
    fetch: (url, init) => app().fetch(new Request(url, init), { authInfo }),
  });
  return { client, transport };
}

function marks(board: Board, seat: "X" | "O") {
  return board.filter((square) => square === seat).length;
}

it("shares framework bindings between agent and MCP without sharing exposure lists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shared-framework-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const lookup = defineEffect({
    key: "fixture/lookup/1",
    context: z.object({}),
    response: z.string(),
  });
  const inspect = defineTool("fixture/inspect/1")
    .named("inspect_value")
    .parameters(z.object({}))
    .capabilities({ lookup })
    .execute(function* (_, ctx) {
      return yield* unwrap(ctx.call.lookup({}));
    });
  const framework = configureFramework({
    database: join(dir, "shared.sqlite"),
    *effects({ effects }) {
      yield* effects.install(lookup, function* () {
        return { ok: true, value: "bound-at-deployment" };
      });
    },
  });
  const peer = await responsesServer({ tool: "inspect_value" }, { text: ["Done"] });
  vi.stubEnv("OPENAI_BASE_URL", peer.baseUrl);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const agent = createNodeChatApp(framework, {
    id: "shared-agent/1",
    system: "Inspect.",
    model: "openai/gpt-4o-mini",
    tools: [inspect, playTtt],
  });
  const mcp = createMcpApp(framework, {
    name: "inspection",
    version: "1",
    secret: "shared-framework-acceptance-signing-secret",
    tools: [inspect],
  });
  onTestFinished(() => agent.close());
  onTestFinished(() => mcp.close());
  const { client, transport } = connect(() => mcp, { autoFulfill: true });
  await client.connect(transport);
  onTestFinished(() => client.close());
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["inspect_value"]);
  expect((await client.callTool({ name: "inspect_value", arguments: {} })).content).toEqual([
    { type: "text", text: JSON.stringify("bound-at-deployment") },
  ]);
  await framework.runtime.start(() =>
    agent
      .createRun("one", {
        type: "message",
        command: crypto.randomUUID(),
        after: null,
        prompt: "Inspect",
      })
      .run(),
  ).result;
  expect(peer.requests[0].tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "play_ttt" }),
      expect.objectContaining({ name: "inspect_value" }),
    ]),
  );
  expect(JSON.stringify(peer.requests[1].input)).toContain("bound-at-deployment");
});

forEachRuntime((runtime) => {
  function temporaryDirectory() {
    const dir = mkdtempSync(join(tmpdir(), "mcp-ttt-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function assemble(dir: string) {
    const audit = defineEffect({ key: "test/audit/1", context: z.string(), response: z.null() });
    const audited: string[] = [];
    let games = 0;
    // The same direct-invocation host: storage plus installed effects.
    const host = createToolHost(runtime, {
      name: "games",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "games.sqlite"))),
      // Installed for every command but neither exposed nor declared by playTtt.
      *configure(session) {
        yield* session.effects.install(audit, function* (entry) {
          audited.push(entry);
          return { ok: true, value: null };
        });
      },
    });
    const app = createMcpApp(
      { runtime, host },
      {
        name: "yo-ttt",
        version: "0.1.0",
        secret: "mcp-ttt-acceptance-request-state-key",
        tools: [playTtt],
        createExecutionId: () => `game-${++games}`,
      },
    );
    onTestFinished(() => app.close());
    return { app, audited, host };
  }

  it(`${runtime.name}: a real MCP client plays the unchanged playTtt through elicitation`, async () => {
    const dir = temporaryDirectory();
    const audit = defineEffect({ key: "test/audit/1", context: z.string(), response: z.null() });
    const audited: string[] = [];
    let installed = false;
    const framework = configureFramework({
      database: join(dir, "games.sqlite"),
      *effects({ effects }) {
        yield* effects.install(audit, function* (entry) {
          audited.push(entry);
          return { ok: true, value: null };
        });
        installed = true;
      },
    });
    const app = createMcpApp(framework, {
      name: "yo-ttt",
      version: "1",
      secret: "mcp-ttt-acceptance-request-state-key",
      tools: [playTtt],
      createExecutionId: () => "game-1",
    });
    onTestFinished(() => app.close());
    const { client, transport } = connect(() => app, { autoFulfill: true });
    const boards: Seen[] = [];
    const script = [0, 3, 1, 4, 2];
    client.setRequestHandler("elicitation/create", (request) => {
      boards.push(seen(request.params));
      return { action: "accept", content: { position: script[boards.length - 1] } };
    });
    await client.connect(transport);
    onTestFinished(() => client.close());

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["play_ttt"]);
    expect(tools[0]).toMatchObject({
      description: playTtt.description,
      inputSchema: { type: "object" },
    });
    await expect(client.callTool({ name: "test/audit/1", arguments: {} })).rejects.toThrow();

    const result = await client.callTool({ name: "play_ttt", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      board: ["X", "X", "X", "O", "O", null, null, null, null],
      winner: "X",
    });
    // Every round answered the board it was shown; each successor has exactly one more mark.
    expect(boards.map(({ seat }) => seat)).toEqual(["X", "O", "X", "O", "X"]);
    expect(new Set(boards.map(({ execution }) => execution))).toEqual(new Set(["game-1"]));
    expect(boards[1].board).toEqual(["X", null, null, null, null, null, null, null, null]);
    boards.forEach(({ board }, round) => {
      expect(marks(board, "X") + marks(board, "O")).toBe(round);
    });
    expect(installed).toBe(true);
    expect(audited).toEqual([]);

    // A fresh tools/call whose execution ID collides with an existing invocation fails rather than resuming.
    const duplicate = await client.callTool({ name: "play_ttt", arguments: {} });
    expect(duplicate).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("already exists") }],
    });
  });

  it(`${runtime.name}: a duplicate returns a signed continuation, not an implicit drive`, async () => {
    const { app, host } = assemble(temporaryDirectory());
    const { client, transport } = connect(() => app, { autoFulfill: false, clientId: "alice" });
    await client.connect(transport);
    onTestFinished(() => client.close());
    const call = (requestState?: string, inputResponses?: Record<string, unknown>) =>
      client.callTool(
        { name: "play_ttt", arguments: {}, ...{ requestState, inputResponses } },
        { allowInputRequired: true },
      ) as Promise<CallToolResult | InputRequiredResult>;
    const first = await call();
    if (!isInputRequiredResult(first) || !first.requestState) {
      throw new Error("Expected input");
    }
    // A second authorized connection commits the input but never advances.
    await runtime.start(function* () {
      const [move] = yield* host.operations.interactions(playTtt, "game-1");
      yield* host.operations.respond(playTtt, "game-1", {
        grant: move!.grant,
        outcome: { ok: true, value: { position: 4 } },
      });
    }).result;
    const replay = await call(first.requestState, {
      pickMove: { action: "accept", content: { position: 4 } },
    });
    if (isInputRequiredResult(replay)) {
      throw new Error("Unexpected drive");
    }
    const continuation = replay._meta?.["sweatpan.ts/continue"];
    if (typeof continuation !== "string") {
      throw new Error("Missing signed continuation");
    }
    const view = await runtime.start(() => host.operations.read(playTtt, "game-1")).result;
    expect(view?.frontier.position).toBe(2);
    expect(
      await call(continuation, { pickMove: { action: "accept", content: { position: 0 } } }),
    ).toMatchObject({ isError: true });
    const next = await call(continuation);
    if (!isInputRequiredResult(next)) {
      throw new Error("Expected next move");
    }
    const request = next.inputRequests?.pickMove as ElicitRequest;
    expect(seen(request.params)).toMatchObject({ execution: "game-1", seat: "O" });
  });

  it(`${runtime.name}: stale, tampered and repeated MCP replies never add a mark`, async () => {
    const dir = temporaryDirectory();
    let { app, host } = assemble(dir);
    const { client, transport } = connect(() => app, { autoFulfill: false, clientId: "alice" });
    await client.connect(transport);
    onTestFinished(() => client.close());
    const other = connect(() => app, { autoFulfill: false, clientId: "mallory" });
    await other.client.connect(other.transport);
    onTestFinished(() => other.client.close());
    const call = (
      params: { inputResponses?: Record<string, unknown>; requestState?: string },
      caller = client,
    ) =>
      caller.callTool(
        { name: "play_ttt", arguments: {}, ...params },
        { allowInputRequired: true },
      ) as Promise<CallToolResult | InputRequiredResult>;
    const pending = (result: CallToolResult | InputRequiredResult) => {
      if (!isInputRequiredResult(result) || !result.requestState) {
        throw new Error("Expected input_required");
      }
      const request = result.inputRequests?.pickMove as ElicitRequest;
      return { state: result.requestState, ...seen(request.params) };
    };
    const move = (position: number) => ({
      pickMove: { action: "accept", content: { position } },
    });

    const first = pending(await call({}));
    expect(first).toMatchObject({ execution: "game-1", seat: "X" });
    const second = pending(await call({ requestState: first.state, inputResponses: move(4) }));
    expect(second).toMatchObject({ execution: "game-1", seat: "O" });
    expect(second.board).toEqual([null, null, null, null, "X", null, null, null, null]);

    // The first target cannot answer the successor with a different square.
    expect(await call({ requestState: first.state, inputResponses: move(0) })).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Conflicting accepted outcome") }],
    });

    // A signed target names one execution and grant; editing it is refused before delivery.
    const [version, body, mac] = second.state.split(".");
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    payload.p.execution = "game-2";
    const forged = [version, Buffer.from(JSON.stringify(payload)).toString("base64url"), mac].join(
      ".",
    );
    const refused = call({ requestState: forged, inputResponses: move(0) });
    await expect(refused).rejects.toBeInstanceOf(ProtocolError);
    await expect(refused).rejects.toThrow(/requestState/);
    // Another principal cannot replay a target issued to this caller.
    const foreign = call({ requestState: second.state, inputResponses: move(0) }, other.client);
    await expect(foreign).rejects.toThrow(/requestState/);

    // Retrying the already-accepted reply is idempotent and returns the current turn.
    const retried = pending(await call({ requestState: first.state, inputResponses: move(4) }));
    expect(retried.seat).toBe("O");
    expect(retried.board).toEqual(second.board);

    // An out-of-range reply is rejected by the authored response schema.
    expect(await call({ requestState: second.state, inputResponses: move(9) })).toMatchObject({
      isError: true,
    });

    // Replace the server: the signed target and durable storage are all a retry needs.
    await app.close();
    ({ app, host } = assemble(dir));
    const third = pending(await call({ requestState: second.state, inputResponses: move(0) }));
    expect(third.seat).toBe("X");
    expect(third.board).toEqual(["O", null, null, null, "X", null, null, null, null]);

    // Declining is an accepted authored failure, not a transport error; playTtt has no
    // decline branch, so its ask fails the call. The declined target stays answered.
    const declined = await call({
      requestState: third.state,
      inputResponses: { pickMove: { action: "decline" } },
    });
    expect(declined).toMatchObject({ isError: true });
    const after = await runtime.start(() => host.operations.read(playTtt, "game-1")).result;
    expect(after?.interactionHistory.at(-1)).toMatchObject({
      input: { board: third.board, seat: "X" },
      state: "replied",
      outcome: { ok: false, error: { action: "decline" } },
    });
    expect(await call({ requestState: third.state, inputResponses: move(8) })).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Conflicting accepted outcome") }],
    });
  });

  it(`${runtime.name}: MCP drives composed tools with nested child elicitations and enforces child grant safety`, async () => {
    const dir = temporaryDirectory();
    const askStep = defineEffect({
      key: "fixture/mcp-step/1",
      context: z.object({ prompt: z.string() }),
      response: z.object({ answer: z.string() }),
    });
    const innerChild = defineTool("fixture/mcp-inner-child/1")
      .parameters(z.object({ prompt: z.string() }))
      .elicits({ reply: askStep })
      .execute(function* (input, ctx) {
        return yield* unwrap(ctx.elicit.reply({ prompt: input.prompt }));
      });
    const sequentialParent = defineTool("fixture/mcp-seq-parent/1")
      .named("play_match")
      .parameters(z.object({ label: z.string() }))
      .capabilities({ playTtt })
      .execute(function* (input, ctx) {
        const result = yield* unwrap(ctx.call.playTtt({}));
        return { label: input.label, winner: result.winner };
      });
    const deepParent = defineTool("fixture/mcp-deep-parent/1")
      .named("confirm_twice")
      .parameters(z.object({ topic: z.string() }))
      .capabilities({ innerChild })
      .execute(function* (input, ctx) {
        const first = yield* unwrap(ctx.call.innerChild({ prompt: `${input.topic}:1` }));
        const second = yield* unwrap(ctx.call.innerChild({ prompt: `${input.topic}:2` }));
        return { first: first.answer, second: second.answer };
      });
    const host = createToolHost(runtime, {
      name: "composed-mcp",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "composed.sqlite"))),
    });
    let nextId = 0;
    const app = createMcpApp(
      { runtime, host },
      {
        name: "composed",
        version: "1",
        secret: "mcp-composed-acceptance-request-state-key",
        tools: [sequentialParent, deepParent],
        createExecutionId: () => `exec-${++nextId}`,
      },
    );
    onTestFinished(() => app.close());

    // 1. Sequential child elicitation (play_match -> playTtt) completes over auto-fulfill.
    const { client, transport } = connect(() => app, { autoFulfill: true });
    const script = [0, 3, 1, 4, 2];
    let turn = 0;
    const seenTools: string[] = [];
    client.setRequestHandler("elicitation/create", (request) => {
      const meta = request.params._meta?.["sweatpan.ts/elicitation"] as {
        tool: string;
        key: string;
      };
      seenTools.push(meta.tool);
      return { action: "accept", content: { position: script[turn++] } };
    });
    await client.connect(transport);
    onTestFinished(() => client.close());

    const matchResult = await client.callTool({
      name: "play_match",
      arguments: { label: "finals" },
    });
    expect(matchResult.isError).toBeFalsy();
    expect(matchResult.structuredContent).toEqual({ label: "finals", winner: "X" });
    expect(seenTools).toEqual(Array(5).fill(playTtt.id));

    // 2. Manual multi-round child calls verify target isolation and replay conflict detection.
    const manual = connect(() => app, { autoFulfill: false, clientId: "alice" });
    await manual.client.connect(manual.transport);
    onTestFinished(() => manual.client.close());
    const callManual = (params: {
      inputResponses?: Record<string, unknown>;
      requestState?: string;
    }) =>
      manual.client.callTool(
        { name: "confirm_twice", arguments: { topic: "deploy" }, ...params },
        { allowInputRequired: true },
      ) as Promise<CallToolResult | InputRequiredResult>;
    const first = await callManual({});
    if (!isInputRequiredResult(first) || !first.requestState || !first.inputRequests?.reply) {
      throw new Error("Expected input_required for first child");
    }
    const firstReq = first.inputRequests.reply as ElicitRequest;
    expect(firstReq.params._meta?.["sweatpan.ts/elicitation"]).toMatchObject({
      tool: innerChild.id,
      key: "reply",
      context: { prompt: "deploy:1" },
    });

    const second = await callManual({
      requestState: first.requestState,
      inputResponses: { reply: { action: "accept", content: { answer: "yes-1" } } },
    });
    if (!isInputRequiredResult(second) || !second.requestState || !second.inputRequests?.reply) {
      throw new Error("Expected input_required for second child");
    }
    const secondReq = second.inputRequests.reply as ElicitRequest;
    expect(secondReq.params._meta?.["sweatpan.ts/elicitation"]).toMatchObject({
      tool: innerChild.id,
      key: "reply",
      context: { prompt: "deploy:2" },
    });

    // Replaying the first child's requestState with a conflicting answer is rejected cleanly.
    const conflicted = (await callManual({
      requestState: first.requestState,
      inputResponses: { reply: { action: "accept", content: { answer: "tampered" } } },
    })) as CallToolResult;
    expect(conflicted).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Conflicting accepted outcome") }],
    });

    // Completing the second child returns the parent's structured result.
    const finished = (await callManual({
      requestState: second.requestState,
      inputResponses: { reply: { action: "accept", content: { answer: "yes-2" } } },
    })) as CallToolResult;
    expect(finished.isError).toBeFalsy();
    expect(finished.structuredContent).toEqual({ first: "yes-1", second: "yes-2" });
  });

  it(`${runtime.name}: MCP fails fast when a declared child elicit is not MCP-form-expressible`, () => {
    const dir = temporaryDirectory();
    const nestedElicit = defineEffect({
      key: "fixture/mcp-nested/1",
      context: z.object({}),
      response: z.object({ nested: z.object({ deep: z.string() }) }),
    });
    const child = defineTool("fixture/mcp-nested-child/1")
      .parameters(z.object({}))
      .elicits({ nested: nestedElicit })
      .execute(function* (_, ctx) {
        return yield* unwrap(ctx.elicit.nested({}));
      });
    const parent = defineTool("fixture/mcp-nested-parent/1")
      .named("nested_parent")
      .parameters(z.object({}))
      .capabilities({ child })
      .execute(function* (_, ctx) {
        return yield* unwrap(ctx.call.child({}));
      });
    const host = createToolHost(runtime, {
      name: "nested-mcp",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "nested.sqlite"))),
    });
    expect(() =>
      createMcpApp(
        { runtime, host },
        {
          name: "nested",
          version: "1",
          secret: "mcp-nested-acceptance-request-state-key",
          tools: [parent],
        },
      ),
    ).toThrow(/not a primitive form field/);
  });

  it(`${runtime.name}: tools with .samples() and iterable/rejecting implementTool handlers work on ToolHost and MCP`, async () => {
    const dir = temporaryDirectory();
    const readBytes = defineEffect({
      key: "fixture/read-bytes/1",
      context: z.object({ mode: z.enum(["ok", "deny"]) }),
      response: z.instanceof(Uint8Array),
    });
    const inspectAndSummarize = defineTool("fixture/inspect-summarize/1")
      .named("inspect_and_summarize")
      .parameters(z.object({ mode: z.enum(["ok", "deny"]) }))
      .capabilities({ readBytes })
      .samples()
      .execute(function* (input, ctx) {
        const bytesOutcome = yield* ctx.capabilities.readBytes(input);
        if (!bytesOutcome.ok) {
          return { status: "denied" as const, reason: String(bytesOutcome.error) };
        }
        const summary = yield* ctx.sample({
          prompt: `Summarize ${bytesOutcome.value.length} bytes`,
        });
        const meta = yield* ctx.sample({
          prompt: "Score it",
          schema: z.object({ score: z.number() }),
        });
        return {
          status: "ok" as const,
          bytes: [...bytesOutcome.value],
          summary,
          score: meta.score,
        };
      });

    const installBytes = implementTool(inspectAndSummarize, {
      readBytes({ mode }) {
        if (mode === "deny") {
          return reject("access denied");
        }
        // Returns a Uint8Array (built-in iterable) — must be wrapped as data, never yield*-ed.
        return new Uint8Array([1, 2, 3]);
      },
    });
    const installGen = implementTool(inspectAndSummarize, {
      *readBytes({ mode }) {
        if (mode === "deny") {
          return { ok: false, error: "gen denied" };
        }
        return { ok: true, value: new Uint8Array([4, 5]) };
      },
    });

    // 1. Direct host + MCP with sample option and sync iterable/reject handler
    const host = createToolHost(runtime, {
      name: "sampled-mcp",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "sampled.sqlite"))),
      *sample({ prompt, schema }) {
        return {
          ok: true,
          value: schema ? { score: 42 } : `sampled:${prompt}`,
        };
      },
      configure: installBytes,
    });
    const app = createMcpApp(
      { runtime, host },
      {
        name: "sampled",
        version: "1",
        secret: "mcp-sampled-acceptance-request-state-key",
        tools: [inspectAndSummarize],
      },
    );
    onTestFinished(() => app.close());
    const { client, transport } = connect(() => app, { autoFulfill: true });
    await client.connect(transport);
    onTestFinished(() => client.close());

    const okResult = await client.callTool({
      name: "inspect_and_summarize",
      arguments: { mode: "ok" },
    });
    expect(okResult.isError).toBeFalsy();
    expect(okResult.structuredContent).toEqual({
      status: "ok",
      bytes: [1, 2, 3],
      summary: "sampled:Summarize 3 bytes",
      score: 42,
    });

    const deniedResult = await client.callTool({
      name: "inspect_and_summarize",
      arguments: { mode: "deny" },
    });
    expect(deniedResult.isError).toBeFalsy();
    expect(deniedResult.structuredContent).toEqual({
      status: "denied",
      reason: "access denied",
    });

    // 2. Non-yielding generator handler stays polymorphic across both runtimes
    const genHost = createToolHost(runtime, {
      name: "sampled-gen",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "gen.sqlite"))),
      *sample({ schema }) {
        return { ok: true, value: schema ? { score: 7 } : "gen-summary" };
      },
      configure: installGen,
    });
    const genStep = await runtime.start(() =>
      genHost.operations.invoke(inspectAndSummarize, "g1", { mode: "ok" }),
    ).result;
    expect(genStep).toEqual({
      done: true,
      state: "completed",
      value: { status: "ok", bytes: [4, 5], summary: "gen-summary", score: 7 },
    });

    // 3. Tools returning void/undefined emit valid string MCP TextContent ("null")
    const ping = defineTool("fixture/void-ping/1")
      .named("void_ping")
      .parameters(z.object({}))
      .execute(function* () {});
    const voidApp = createMcpApp(
      { runtime, host },
      {
        name: "void-mcp",
        version: "1",
        secret: "mcp-void-acceptance-request-state-key",
        tools: [ping],
      },
    );
    onTestFinished(() => voidApp.close());
    const voidClient = connect(() => voidApp, { autoFulfill: true });
    await voidClient.client.connect(voidClient.transport);
    onTestFinished(() => voidClient.client.close());
    const voidResult = await voidClient.client.callTool({ name: "void_ping", arguments: {} });
    expect(voidResult.isError).toBeFalsy();
    expect(voidResult.content).toEqual([{ type: "text", text: "null" }]);
  });
});
