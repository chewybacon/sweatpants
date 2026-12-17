import { createServer } from "node:http";
import { once } from "node:events";
import {
  advise,
  counts,
  nested,
  bookFlight as book,
  reserveSeat,
  issue,
  echo,
} from "../../examples/programs/tools.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { configureFramework, createNodeChatApp } from "@sweatpan.ts/agent/node";
import { createMcpApp } from "@sweatpan.ts/protocol-mcp";
import { createHttpChatClient } from "@sweatpan.ts/chat-client";
import { createProviderChatSampling, createToolSampleHandler } from "@sweatpan.ts/chat";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { createEnvironment, lua } from "@sweatpan.ts/codemode/node";
import { bookFlight } from "../../../../../apps/yo-chat-v2/src/tools/book-flight.ts";
import { createFlightEffects } from "../../../../../apps/yo-chat-v2/src/server/flight-chat-setup.ts";
import { responsesServer } from "../../examples/openai-responses-server.ts";

async function decisionPeer(retry = false) {
  const requests: unknown[] = [];
  const decisions = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) {
      data += chunk;
    }
    requests.push(JSON.parse(data));
    if (retry) {
      retry = false;
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        answer: { type: "bool", probability: 0.95 },
        source: { api: "review", provider: "local", model: "trip", responseModel: null },
        usage: null,
      }),
    );
  });
  decisions.listen(0, "127.0.0.1");
  await once(decisions, "listening");
  onTestFinished(async () => {
    decisions.close();
    decisions.closeAllConnections();
    await once(decisions, "close");
  });
  const addr = decisions.address();
  if (!addr || typeof addr === "string") {
    throw new Error("No decision endpoint");
  }
  const url = "http://127.0.0.1:" + addr.port;
  return { url, requests };
}

it("replays the accepted structured sample and decision without parsing or calling again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "advice-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { url, requests } = await decisionPeer(true);
  const peer = await responsesServer({ text: ['{"text":"Bring ', 'a hat."}'] });
  function connect() {
    const host = configureFramework({
      database: join(dir, "db.sqlite"),
      *sample(request) {
        const resolved = yield* host.runtime.fromPromise(() =>
          createPiAiCatalogProvider(host.runtime, "openai/gpt-4o-mini", peer.baseUrl),
        );
        return yield* createToolSampleHandler(
          createProviderChatSampling(resolved.model, resolved.provider),
        )(request);
      },
      decide: {
        *decide(question) {
          return yield* host.runtime.fromPromise(async (signal) => {
            const request = () =>
              fetch(url, { method: "POST", body: JSON.stringify(question), signal });
            const result = await request();
            if (result.status === 503) {
              await result.body?.cancel();
              return (await request()).json();
            }
            return result.json();
          });
        },
      },
    });
    const project = join(import.meta.dirname, "../../examples/programs/tsconfig.json");
    const program = createEnvironment(host, {
      language: lua({ project }),
      tools: [advise],
      revision: "advice/1",
    });
    return async (op: string, data: unknown) => {
      const response = await program.fetch(
        new Request("http://local/" + op, { method: "POST", body: JSON.stringify(data) }),
      );
      return response.json();
    };
  }
  const before = counts.samples;
  const run = await connect()("execute", {
    commandId: "a",
    source: 'return advise({prompt="Travel tip"})',
  });
  expect(run.snapshot).toMatchObject({ state: "waiting" });
  const { runId } = run.receipt;
  const send = connect();
  const [{ target, grant }] = await send("interactions", { runId });
  const outcome = { ok: true, value: { code: "Yes" } };
  expect(await send("respond", { runId, target, grant, outcome })).toMatchObject({
    snapshot: { state: "completed", value: { code: "yes", text: "Bring a hat.", useful: true } },
  });
  expect(counts.samples).toBe(before + 1);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({
    input: { text: "Bring a hat." },
    question: { type: "bool" },
  });
  expect(requests[1]).toEqual(requests[0]);
  expect(peer.requests).toHaveLength(1);
});

it("resolves one private owned seat through direct, MCP, an ordered chat batch and Lua", async () => {
  const dir = mkdtempSync(join(tmpdir(), "owned-seat-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const ledger: string[] = [];
  const airline = createServer(async (req, res) => {
    let key = "";
    for await (const chunk of req) {
      key += chunk;
    }
    ledger.push(key);
    res.end("T-" + key);
  });
  airline.listen(0, "127.0.0.1");
  await once(airline, "listening");
  onTestFinished(async () => {
    airline.close();
    airline.closeAllConnections();
    await once(airline, "close");
  });
  const addr = airline.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Missing airline endpoint");
  }
  const endpoint = "http://127.0.0.1:" + addr.port;
  function open() {
    const framework = configureFramework({
      database: join(dir, "journey.sqlite"),
      routing: { fallback: "none", revision: "travel/1" },
      *effects({ effects }) {
        yield* effects.install(reserveSeat, { kind: "owned", revision: "private-seat/1" });
        yield* effects.install(issue, function* (key) {
          const value = yield* framework.runtime.fromPromise(async (signal) =>
            (await fetch(endpoint, { method: "POST", body: key, signal })).text(),
          );
          return { ok: true as const, value };
        });
      },
    });
    return framework;
  }
  const answer = { code: "2B" };
  const { host, runtime } = open();
  const start = await runtime.start(() => host.operations.invoke(book, "trip", { route: "direct" }))
    .result;
  if (start.state !== "waiting") {
    throw new Error("Missing seat choice");
  }
  const { target, grant } = start.interactions[0];
  expect(target.program).toBe(reserveSeat.id);
  const reopened = open();
  expect(
    await reopened.runtime.start(function* () {
      yield* reopened.host.operations.respond(book, "trip", {
        target,
        grant,
        outcome: { ok: true, value: answer },
      });
      return yield* reopened.host.operations.run(book, "trip");
    }).result,
  ).toMatchObject({ state: "completed", value: { seat: "2b", ticket: "T-direct:2b" } });
  const mcp = createMcpApp(open(), {
    name: "seats",
    version: "1",
    secret: "test-only-private-seat-key-acceptance",
    tools: [book],
  });
  onTestFinished(() => mcp.close());
  const client = new Client(
    { name: "airline", version: "1" },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      inputRequired: { autoFulfill: true },
    },
  );
  client.setRequestHandler("elicitation/create", () => ({ action: "accept", content: answer }));
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://local/mcp"), {
      fetch: (url, init) => mcp.fetch(new Request(url, init)),
    }),
  );
  onTestFinished(() => client.close());
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["book"]);
  const result = await client.callTool({ name: "book", arguments: { route: "mcp" } });
  expect(result.content[0]).toMatchObject({
    type: "text",
    text: expect.stringContaining("T-mcp:2b"),
  });

  const peer = await responsesServer(
    {
      parts: [
        { type: "tool", callId: "seat", name: "book", arguments: '{"route":"chat"}' },
        { type: "tool", callId: "other-seat", name: "book", arguments: '{"route":"second"}' },
        { type: "tool", callId: "length", name: "echo", arguments: '{"text":"12345"}' },
      ],
    },
    { text: ["Booked"] },
  );
  vi.stubEnv("OPENAI_BASE_URL", peer.baseUrl);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const config = {
    id: "agent/1",
    system: "Book travel",
    model: "openai/gpt-4o-mini",
    tools: [book, echo],
  };
  let agent = createNodeChatApp(open(), config);
  onTestFinished(() => agent.close());
  const state = new Map<string, string>();
  const chat = createHttpChatClient(
    { endpoint: "/chat", tools: config.tools },
    {
      storage: {
        getItem: (key) => state.get(key) ?? null,
        setItem(key, value) {
          state.set(key, value);
        },
      },
      async fetch(url, init) {
        const request = new Request(new URL(String(url), "http://local"), init);
        const params = { thread: new URL(request.url).pathname.split("/").at(-1)! };
        return request.method === "GET"
          ? agent.handlers.GET({ request, params })
          : agent.handlers.POST({ request, params });
      },
    },
  );
  onTestFinished(() => chat.disconnect());
  await chat.connect();
  await chat.send("Book a flight");
  expect(chat.interactions.getSnapshot()).toMatchObject([
    { program: reserveSeat.id, canRespond: true },
    { program: reserveSeat.id, canRespond: true },
  ]);
  expect(JSON.stringify(peer.requests[0]?.tools)).not.toContain(reserveSeat.id);
  await agent.close();
  agent = createNodeChatApp(open(), config);
  await chat.refresh();
  const [firstSeat, secondSeat] = chat.interactions.getSnapshot();
  expect(firstSeat!.id).not.toBe(secondSeat!.id);
  await secondSeat!.respond({ code: "3C" });
  const remaining = chat.interactions.getSnapshot().filter((item) => item.canRespond);
  expect(remaining.map((item) => item.id)).toEqual([firstSeat!.id]);
  await remaining[0]!.respond(answer);
  const next = peer.requests[1]?.input as { type: string; call_id: string; output: string }[];
  expect(next.filter((item) => item.type === "function_call_output")).toMatchObject([
    { call_id: "seat", output: expect.stringContaining("T-chat:2b") },
    { call_id: "other-seat", output: expect.stringContaining("T-second:3c") },
    { call_id: "length", output: expect.stringContaining("5") },
  ]);

  const project = join(import.meta.dirname, "../../examples/programs/tsconfig.json");
  function program() {
    const app = createEnvironment(open(), {
      language: lua({ project }),
      tools: [book],
      revision: "trips/1",
    });
    return async (op: string, body: unknown) =>
      (
        await app.fetch(
          new Request("http://local/" + op, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        )
      ).json();
  }
  const send = program();
  const { receipt, snapshot } = await send("execute", {
    commandId: "booking",
    source: 'return book({route="lua"})',
  });
  expect(snapshot).toMatchObject({ state: "waiting", waits: [{ key: "chooseSeat" }] });
  expect(JSON.stringify(snapshot)).not.toContain("private-seat/1");
  const [question] = await send("interactions", { runId: receipt.runId });
  const reply = {
    runId: receipt.runId,
    target: question.target,
    grant: question.grant,
    outcome: { ok: true, value: answer },
  };
  expect(await program()("respond", reply)).toMatchObject({
    snapshot: { state: "completed", value: { seat: "2b", ticket: "T-lua:2b" } },
  });
  const refused = await send("execute", {
    commandId: "declined",
    source: 'return book({route="declined"})',
  });
  const [choice] = await send("interactions", { runId: refused.receipt.runId });
  expect(
    await program()("respond", {
      runId: refused.receipt.runId,
      target: choice.target,
      grant: choice.grant,
      outcome: { ok: false, error: "declined" },
    }),
  ).toMatchObject({ snapshot: { state: "completed", value: { declined: true } } });
  expect(ledger).toEqual(["direct:2b", "mcp:2b", "second:3c", "chat:2b", "lua:2b"]);
  expect(await program()("respond", reply)).toMatchObject({
    accepted: true,
    duplicate: true,
    snapshot: { state: "completed" },
  });
  expect(ledger).toHaveLength(5);
});

it("books through direct, MCP, chat and Lua with one declaration and streamed provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "consumers-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const route = { from: "SFO", destination: "BOS" };
  const tip = { text: ["Pack ", "light."] };
  const sample = { text: ['{"text":"Pack ', 'light."}'] };
  const { url, requests } = await decisionPeer();
  const advice = { code: "yes", text: "Pack light.", useful: true };
  const input = { prompt: "Travel tip" };
  const peer = await responsesServer(
    tip,
    sample,
    tip,
    sample,
    { parts: [{ type: "tool", name: "book_flight", arguments: JSON.stringify(route) }] },
    tip,
    {
      parts: [
        { type: "tool", callId: "call_advise", name: "advise", arguments: JSON.stringify(input) },
      ],
    },
    sample,
    { text: ["Booked"] },
    tip,
    sample,
  );
  vi.stubEnv("OPENAI_BASE_URL", peer.baseUrl);
  const model = "openai/gpt-4o-mini";
  const framework = configureFramework({
    database: join(dir, "tools.sqlite"),
    effects: createFlightEffects({ ticket: () => "T-A" }),
    decide: {
      *decide(question) {
        return yield* framework.runtime.fromPromise(async (signal) => {
          const response = await fetch(url, {
            method: "POST",
            body: JSON.stringify(question),
            signal,
          });
          return response.json();
        });
      },
    },
    *sample(request) {
      const resolved = yield* framework.runtime.fromPromise(() =>
        createPiAiCatalogProvider(framework.runtime, model, peer.baseUrl),
      );
      return yield* createToolSampleHandler(
        createProviderChatSampling(resolved.model, resolved.provider),
      )(request);
    },
  });
  const { runtime, host } = framework;
  const choices = [{ flightId: "FL001" }, { row: 2, seat: "B" }];
  const expected = { flight: { id: "FL001" }, seat: "2B", travelTip: "Pack light.", ticket: "T-A" };
  const direct = await runtime.start(function* () {
    const driver = yield* host.drive(bookFlight, "direct", { input: route });
    let step = yield* driver.operations.next();
    for (const value of choices) {
      if (step.state !== "waiting") {
        throw new Error("Expected a selection");
      }
      const { target, grant } = step.interactions[0];
      step = yield* driver.operations.next({ target, grant, outcome: { ok: true, value } });
    }
    return step;
  }).result;
  expect(direct).toMatchObject({ state: "completed", value: expected });

  const decision = await runtime.start(function* () {
    const driver = yield* host.drive(advise, "advice", { input });
    const step = yield* driver.operations.next();
    if (step.state !== "waiting") {
      throw new Error("No advice interaction");
    }
    const { target, grant } = step.interactions[0];
    return yield* driver.operations.next({
      target,
      grant,
      outcome: { ok: true, value: { code: "Yes" } },
    });
  }).result;
  expect(decision).toMatchObject({ state: "completed", value: advice });

  const mcp = createMcpApp(framework, {
    name: "airline",
    version: "1",
    secret: "travel-client-acceptance-signing-secret",
    tools: [bookFlight, advise],
  });
  onTestFinished(() => mcp.close());
  const client = new Client(
    { name: "traveler", version: "1" },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      inputRequired: { autoFulfill: true },
    },
  );
  client.setRequestHandler("elicitation/create", (request) => {
    const meta = request.params._meta?.["sweatpan.ts/elicitation"] as { key: string };
    const fields: Record<string, string | number> =
      meta.key === "approve"
        ? { code: "Yes" }
        : meta.key === "pickFlight"
          ? { flightId: "FL001" }
          : { row: 2, seat: "B" };
    return { action: "accept", content: fields };
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://local/mcp"), {
      fetch: (url, init) => mcp.fetch(new Request(url, init)),
    }),
  );
  onTestFinished(() => client.close());
  expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
    "advise",
    "book_flight",
  ]);
  const mcpResult = await client.callTool({ name: "book_flight", arguments: route });
  const content = mcpResult.content[0];
  if (content?.type !== "text") {
    throw new Error("Expected a booking");
  }
  expect(JSON.parse(content.text)).toMatchObject(expected);
  const item = (await client.callTool({ name: "advise", arguments: input })).content[0];
  if (item?.type !== "text") {
    throw new Error("No MCP advice");
  }
  expect(JSON.parse(item.text)).toEqual(advice);

  const agent = createNodeChatApp(framework, {
    id: "airline/1",
    system: "Book travel",
    model,
    tools: [bookFlight, advise],
  });
  onTestFinished(() => agent.close());
  const state = new Map<string, string>();
  const chat = createHttpChatClient(
    { endpoint: "/chat", tools: [bookFlight, advise] },
    {
      storage: {
        getItem: (key) => state.get(key) ?? null,
        setItem(key, value) {
          state.set(key, value);
        },
      },
      async fetch(url, init) {
        const request = new Request(new URL(String(url), "http://localhost"), init);
        const params = { thread: new URL(request.url).pathname.split("/").at(-1)! };
        return request.method === "GET"
          ? agent.handlers.GET({ request, params })
          : agent.handlers.POST({ request, params });
      },
    },
  );
  onTestFinished(() => chat.disconnect());
  await chat.connect();
  await chat.send("Book a trip");
  for (const choice of [...choices, { code: "Yes" }]) {
    const message = chat.getSnapshot().messages.at(-1);
    const call =
      message?.role === "assistant"
        ? message.parts.find((part) => part.type === "tool")
        : undefined;
    const part = call?.parts.at(-1);
    if (part?.type !== "interaction") {
      throw new Error("Missing participant");
    }
    await part.interaction.respond(choice);
  }
  expect(JSON.stringify(peer.requests.at(-1)?.input)).toContain("Pack light.");
  expect(JSON.stringify(peer.requests.at(-1)?.input)).toContain("2B");

  expect(JSON.stringify(peer.requests.at(-1)?.input)).toContain("useful");
  expect(JSON.stringify(peer.requests.at(-1)?.tools)).not.toContain("execute");
  const project = join(import.meta.dirname, "../../../../../apps/yo-workflow-v2/tsconfig.json");
  const program = createEnvironment(framework, { language: lua({ project }), tools: [bookFlight] });
  async function post(action: string, data: unknown) {
    const response = await program.fetch(
      new Request("http://local/" + action, { method: "POST", body: JSON.stringify(data) }),
    );
    return response.json();
  }
  let result = await post("execute", {
    source: "return book_flight(input)",
    input: route,
    commandId: "lua",
  });
  const { runId } = result.receipt;
  for (const value of choices) {
    const [{ target, grant }] = await post("interactions", { runId });
    result = await post("respond", { runId, target, grant, outcome: { ok: true, value } });
  }
  expect(result.snapshot).toMatchObject({ state: "completed", value: expected });
  const program2 = createEnvironment(framework, {
    language: lua({ project: join(import.meta.dirname, "../../examples/programs/tsconfig.json") }),
    tools: [advise, nested],
  });
  async function submit(op: string, body: unknown) {
    const result = await program2.fetch(
      new Request("http://local/" + op, { method: "POST", body: JSON.stringify(body) }),
    );
    return result.json();
  }
  async function resolve(source: string, value: unknown) {
    const {
      receipt: { runId },
    } = await submit("execute", { commandId: source, source });
    const [{ target, grant }] = await submit("interactions", { runId });
    return submit("respond", { runId, target, grant, outcome: { ok: true, value } });
  }
  expect(await resolve('return advise({prompt="Travel tip"})', { code: "Yes" })).toMatchObject({
    snapshot: { value: advice },
  });
  expect(requests).toHaveLength(4);
  for (const request of requests) {
    expect(request).toEqual(requests[0]);
  }
  for (const index of [1, 3, 7, 10]) {
    const prompt = JSON.stringify(peer.requests[index]?.input);
    expect(prompt).toContain("Travel tip!");
    expect(prompt).not.toContain("Travel tip!!");
  }
  expect(() =>
    createMcpApp(framework, {
      name: "nested",
      version: "1",
      secret: "travel-client-acceptance-signing-secret",
      tools: [nested],
    }),
  ).toThrow(/nested.*primitive/i);
  const choice = { seat: { row: 2 } };
  expect(await resolve('return nested({name="Seat"})', choice)).toMatchObject({
    snapshot: { value: choice },
  });
  expect(
    await runtime.start(function* () {
      const driver = yield* host.drive(nested, "nested", { input: { name: "Seat" } });
      const step = yield* driver.operations.next();
      if (step.state !== "waiting") {
        throw new Error("No nested prompt");
      }
      const { target, grant } = step.interactions[0];
      return yield* driver.operations.next({ target, grant, outcome: { ok: true, value: choice } });
    }).result,
  ).toMatchObject({ state: "completed", value: choice });
});
