import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { serialize, deserialize } from "node:v8";
import { createLuaEvaluator, luaLibraryWasmUrl } from "@sweatpan.ts/codemode-runtime-lua";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";
import { configureFramework } from "@sweatpan.ts/agent/infrastructure";
import { createEnvironment, lua } from "@sweatpan.ts/codemode/node";
import { buildContracts, toolContracts } from "@sweatpan.ts/codemode/build";
import { build } from "vite";
import { defineTool } from "@sweatpan.ts/tools";
import { z } from "zod";
import {
  advise,
  arrange,
  badSchema,
  broken,
  counts,
  data,
  echo,
  explicit,
  issue,
  issueTicket,
  recursive,
  unknownResult,
} from "../../examples/programs/tools.ts";

const project = new URL("../../examples/programs/tsconfig.json", import.meta.url);
type Options = Parameters<typeof createEnvironment>[1];
type Host = ReturnType<typeof configureFramework>;
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "lua-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function rig() {
  const database = join(directory(), "history.sqlite");
  const issued: string[] = [];
  function configure() {
    return configureFramework({
      database,
      *effects({ effects }) {
        yield* effects.provide(issue, (route) => {
          issued.push(route);
          return "T-" + route;
        });
      },
    });
  }
  function open(options: Partial<Options> = {}, host: Host = configure()) {
    const app = createEnvironment(host, {
      language: lua({ project }),
      revision: "travel/1",
      tools: [issueTicket, echo, explicit, broken, data],
      ...options,
    });
    async function send(op: string, payload: unknown) {
      const response = await app.fetch(
        new Request("http://test/" + op, { method: "POST", body: JSON.stringify(payload) }),
      );
      return response.json();
    }
    async function answer(runId: string, code = "A") {
      const [{ target, grant }] = await send("interactions", { runId });
      return { runId, target, grant, outcome: { ok: true, value: { code } } };
    }
    return {
      send,
      answer,
      execute: (source: string, input: unknown = null, commandId = crypto.randomUUID() as string) =>
        send("execute", { commandId, source, input }),
    };
  }
  return { issued, open, configure, database };
}

it("builds equivalent Vite and standalone contracts and rejects unsupported selections", async () => {
  const contracts = buildContracts(project);
  expect(contracts.tools["issue/1"]).toMatchObject({
    result: { properties: { id: { type: "string" } } },
  });
  const output = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [toolContracts(project)],
    build: {
      write: false,
      ssr: true,
      rollupOptions: {
        input: new URL("../../examples/programs/tools.ts", import.meta.url).pathname,
      },
    },
  });
  if (!("output" in output)) {
    throw new Error("Expected a single build");
  }
  const asset = output.output.find((file) => file.fileName === "contracts.json");
  if (asset?.type !== "asset") {
    throw new Error("Expected server contracts");
  }
  expect(JSON.parse(String(asset.source))).toEqual(contracts);
  const { open } = rig();
  expect(() => open({ tools: [badSchema] })).toThrow(/badSchema.*incompatible/);
  expect(() => open({ tools: [unknownResult] })).toThrow(/unknownResult.*unsupported/);
  expect(() => open({ tools: [recursive] })).toThrow(/recursive.*children.*recursive/);
  expect(() =>
    open({ tools: [echo], language: lua({ project, contracts: { ...contracts, tools: {} } }) }),
  ).toThrow(/echo.*missing/);
  const impossible = defineTool("huge")
    .named("a".repeat(32000))
    .parameters(z.string())
    .execute(function* (value) {
      return value;
    });
  expect(() => open({ tools: [impossible] })).toThrow(/no room/);
  expect(() =>
    open({
      tools: [issueTicket],
      language: lua({ project, contracts: { ...contracts, revision: "old" } }),
    }),
  ).toThrow(/issue.*stale/);
  for (const alias of [
    "if",
    "string",
    "workflow",
    "describe",
    "input",
    "a.b",
    "3D",
    "discover",
    "table",
    "pcall",
  ]) {
    const tool = defineTool("test")
      .named(alias)
      .parameters(z.string())
      .execute(function* (s) {
        return s;
      });
    expect(() => open({ tools: [tool] })).toThrow(/test: invalid/);
  }
  expect(() => open({ tools: [echo, echo] })).toThrow(/duplicate/);
});

it("invalidates contracts on imported fields, source, compiler profile and project configuration", () => {
  // Keep the real consumer's node_modules resolution but isolate all build inputs.
  const root = mkdtempSync(join(import.meta.dirname, ".contract-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "tsconfig.json");
  const src = join(root, "consumer.ts");
  const declaration = join(root, "ticket.d.ts");
  function writeConfig(options: Record<string, unknown> = {}) {
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: {
          module: "esnext",
          target: "es2022",
          moduleResolution: "bundler",
          strict: true,
          types: [],
          ...options,
        },
        files: ["consumer.ts"],
      }),
    );
  }
  writeConfig();
  const code = `import { defineTool } from "@sweatpan.ts/tools";
    import { z } from "zod";
    import type { Ticket } from "./ticket";
    throw new Error("must not execute the module");
    export const booking=defineTool("echo").parameters(z.string()).execute(function*(id){
      return {id} as Ticket;
    });`;
  writeFileSync(src, code);
  writeFileSync(declaration, "export interface Ticket {id:string}");
  const before = buildContracts(config);
  expect(before.tools.echo).toMatchObject({ result: { properties: { id: { type: "string" } } } });
  function stale() {
    expect(() =>
      rig().open({ tools: [echo], language: lua({ project: config, contracts: before }) }),
    ).toThrow(/echo.*stale/);
  }
  writeFileSync(declaration, "export interface Ticket {id:string; seat?:number}");
  stale();
  writeFileSync(declaration, "export interface Ticket {id:string}");
  writeFileSync(src, code.replace("return {id}", 'return {id:id+"!"}'));
  stale();
  writeFileSync(src, code);
  writeConfig({ exactOptionalPropertyTypes: true });
  stale();
  writeConfig({ target: "es2023" });
  stale();
});

it("shares the filtered, paged index and refuses forged and hidden calls", async () => {
  const { open, issued } = rig();
  const { execute, send } = open({
    limits: { pageSize: 1, batchSize: 3 },
    access: () => ({
      owner: "user",
      can: (permission, key) => permission !== "visible" || key !== "ticket",
    }),
  });
  const page = await send("discover", { query: "" });
  expect(page).toMatchObject({ items: [{ name: "broken" }], cursor: expect.any(String) });
  expect(await send("discover", { query: "different", cursor: page.cursor })).toMatchObject({
    diagnostic: { code: "invalid-cursor" },
  });
  const names = page.items.map((item: { name: string }) => item.name);
  let next = page;
  while (next.cursor) {
    next = await send("discover", { query: "", cursor: next.cursor });
    expect(next.items).toHaveLength(1);
    names.push(next.items[0].name);
  }
  expect(names).toEqual(["broken", "data", "echo", "explicit"]);
  expect(next).not.toHaveProperty("cursor");
  for (const other of [
    open({ limits: { pageSize: 1 }, access: () => ({ owner: "other", can: () => true }) }),
    open({ limits: { pageSize: 1 }, access: () => ({ owner: "user", can: () => true }) }),
  ]) {
    expect(await other.send("discover", { query: "", cursor: page.cursor })).toMatchObject({
      diagnostic: { code: "invalid-cursor" },
    });
  }
  const detail = await send("describe", { names: ["echo", "ticket", "echo"] });
  expect(detail.items[0].parameters.properties.text.type).toBe("string");
  expect(detail.items[0].examples).toEqual([{ text: "hello" }]);
  expect(JSON.stringify(detail)).not.toContain("PRIVATE METADATA");
  expect(detail.items[1]).toEqual({ name: "ticket", unavailable: true });
  expect(
    await execute(
      'local n=discover({query="ECHO"}).items[1].name return describe({names={n,"ticket",n}})',
    ),
  ).toMatchObject({ snapshot: { value: detail } });
  expect(await send("describe", { names: ["echo", "echo", "echo", "echo"] })).toHaveProperty(
    "kind",
    "invalid",
  );
  expect(await execute('return echo({text="hello"})')).toMatchObject({ snapshot: { value: 5 } });
  for (const expression of [
    'workflow.effect("wrong",{effect="echo",input={text="a"}})',
    'workflow.effect("call",{effect="tickets/issue",input="a"})',
    'workflow.effect("call",{effect="ticket",input={route="SFO"}})',
  ]) {
    expect(await execute("return " + expression)).toMatchObject({
      snapshot: { value: { ok: false } },
    });
  }
  expect(issued).toEqual([]);
});

it("validates source and portable transfers, including non-catchable limits", async () => {
  const { execute, send } = rig().open({ limits: { body: 2, cleanup: 1 } });
  const { limits } = await send("profile", {});
  const text = "local x='ç'\nlocal =";
  expect(await execute(text)).toMatchObject({
    kind: "rejected",
    diagnostic: { code: "syntax", span: { start: 13, end: 20 } },
  });
  expect(await execute("return 1".padEnd(limits.authorBytes))).toMatchObject({
    snapshot: { value: 1 },
  });
  expect(await execute("return 1".padEnd(limits.authorBytes + 1))).toHaveProperty(
    "kind",
    "rejected",
  );
  expect(
    await send("execute", { mode: "simulation", commandId: "a", source: "return 1" }),
  ).toHaveProperty("kind", "rejected");
  for (const input of [
    Number.MAX_SAFE_INTEGER,
    -Number.MAX_SAFE_INTEGER,
    { a: [], b: {}, c: null },
    Array(9999).fill(0),
  ]) {
    expect((await execute("return input", input)).snapshot.value).toEqual(input);
  }
  for (const input of [
    2 ** 53,
    -(2 ** 53),
    Array(10000).fill(0),
    { __workflow_json_array: true },
  ]) {
    expect(await execute("return input", input)).toHaveProperty("kind", "rejected");
  }
  for (const expr of [
    "1/0",
    "{[2]=1}",
    "{[1]=5,x=1}",
    "{__workflow_json_null=true}",
    "require('net')",
    "string.char(255)",
  ]) {
    expect(await execute("return " + expr)).toMatchObject({ snapshot: { state: "failed" } });
  }
  for (const bad of ["cyclic", "fn", "notFinite", "instance", "unsafe", "extra"]) {
    expect(await execute("return data(input)", bad)).toMatchObject({
      snapshot: { diagnostic: { code: "invalid-result" } },
    });
  }
  expect(await execute('return explicit("x")')).toMatchObject({
    snapshot: { diagnostic: { code: "invalid-result" } },
  });
  expect(await execute('return explicit("ok")')).toMatchObject({ snapshot: { value: "ok" } });
  expect(await execute('local ok,e=pcall(broken,"bad") return e.code')).toMatchObject({
    snapshot: { value: "call-failed" },
  });
  for (const script of [
    'for i=1,3 do pcall(broken,"bad") end return true',
    'pcall(table.concat,{},",",1,10001) return true',
    "while true do end",
  ]) {
    expect(await execute(script)).toMatchObject({
      snapshot: { state: "failed", diagnostic: { code: "limit" } },
    });
  }
});

it("enforces both 4 MiB boundaries, the packaged memory ceiling and conversion limits", async () => {
  const { configure, open } = rig();
  const { runtime } = configure();
  const { send, execute } = open();
  const { limits } = await send("profile", {});
  const module = await WebAssembly.compile(readFileSync(luaLibraryWasmUrl));
  // Piccolo's live VM budget excludes the Wasm allocator and wire buffers.
  expect(limits.vmBytes).toBe(32 * 1024 * 1024);
  const allocate =
    'local s="x" for i=1,20 do s=s..s end local t={} for i=1,input do t[i]=s..i end return #t';
  expect(await run(allocate, 29)).toMatchObject({ kind: "completed", value: 29 });
  await expect(run(allocate, 32)).rejects.toThrow("Lua memory budget exceeded");
  function run(source: string, input: unknown) {
    return runtime.start(function* () {
      const evaluator = createLuaEvaluator(runtime, {
        source,
        input,
        loadModule: async () => module,
        decodeRequest: (q) => q,
        decodeResult: (v) => (typeof v === "string" ? v.length : v),
      });
      const guest = yield* evaluator.acquire();
      try {
        return yield* guest.start();
      } finally {
        yield* guest.close();
      }
    }).result;
  }
  const source = "return #input";
  const wire = 4 * 1024 * 1024;
  const available =
    wire - Buffer.byteLength(JSON.stringify({ source, action: "start", input: "" }));
  expect(await run(source, "x".repeat(available))).toEqual({ kind: "completed", value: available });
  await expect(run(source, "x".repeat(available + 1))).rejects.toThrow("command byte budget");
  // This pinned program returns a three-digit fuel count and a 64-byte hex digest.
  const envelope = {
    ok: {
      boundary: { kind: "completed", value: "" },
      calls: [],
      cancelling: false,
      cleanup_depth: 0,
      fuel_used: 152,
      program: "0".repeat(64),
      reason: null,
      vm: null,
    },
  };
  const output = wire - Buffer.byteLength(JSON.stringify(envelope));
  const generate = 'local s="x" for i=1,22 do s=s..s end return string.sub(s,1,input)';
  expect(await run(generate, output)).toEqual({ kind: "completed", value: output });
  await expect(run(generate, output + 1)).rejects.toThrow("output byte budget");
  await expect(run("while true do end", null)).rejects.toThrow("computation budget exceeded");
  expect(limits).toMatchObject({
    wireBytes: wire,
    values: 10000,
    depth: 32,
    concatValues: 10000,
    concatBytes: 1048576,
    fuel: 20000000,
  });
  const deep = "local t={} for i=1,input do t={t} end return t";
  expect(await execute(deep, 32)).toMatchObject({ snapshot: { state: "completed" } });
  expect(await execute(deep, 33)).toMatchObject({
    snapshot: { state: "failed", diagnostic: { code: "limit" } },
  });
  expect(
    await execute('local s="x" for i=1,20 do s=s..s end return #table.concat({s})'),
  ).toMatchObject({ snapshot: { value: 1048576 } });
  expect(
    await execute('local s="x" for i=1,20 do s=s..s end pcall(table.concat,{s,"x"}) return true'),
  ).toMatchObject({ snapshot: { state: "failed", diagnostic: { code: "limit" } } });
});

it("rehydrates the same grant with a matching, absent or foreign checkpoint and blocks missing evidence", async () => {
  const { open, database, issued } = rig();
  const options = { limits: { body: 3 } };
  const app = open(options);
  const source =
    'local n=discover({query="echo"}).items[1].name local t=ticket({route=input}) return {n,t.id,echo({text=input})}';
  const runs = [];
  for (const route of ["A", "B", "C", "D", "E"]) {
    const {
      receipt: { runId },
    } = await app.execute(source, route);
    runs.push({ route, runId, reply: await app.answer(runId) });
  }
  const db = new DatabaseSync(database);
  try {
    function read(runId: string) {
      const row = db
        .prepare("SELECT payload FROM sweatpants_executions WHERE tree=? AND id=?")
        .get(runId, runId);
      return deserialize(row!.payload as Uint8Array);
    }
    function replace(runId: string, checkpoint: unknown) {
      const record = read(runId);
      record.snapshot.checkpoint = checkpoint;
      db.prepare("UPDATE sweatpants_executions SET payload=? WHERE tree=? AND id=?").run(
        serialize(record),
        runId,
        runId,
      );
    }
    const original = read(runs[0]!.runId).snapshot.checkpoint;
    expect(original).toMatchObject({ position: 1, state: { checksum: expect.any(String) } });
    replace(runs[1]!.runId, undefined);
    replace(runs[2]!.runId, original);
    db.prepare("DELETE FROM sweatpants_history WHERE tree=? AND execution=?").run(
      runs[3]!.runId,
      runs[3]!.runId,
    );
    db.prepare("DELETE FROM sweatpants_executions WHERE tree=? AND id=?").run(
      runs[4]!.runId,
      runs[4]!.reply.target.execution,
    );
  } finally {
    db.close();
  }
  const reopened = open(options);
  for (const { route, runId, reply } of runs.slice(0, 3)) {
    expect(await reopened.answer(runId)).toEqual(reply);
    expect(await reopened.send("respond", reply)).toMatchObject({
      snapshot: { state: "completed", value: ["echo", "T-" + route + "!a", 1] },
    });
  }
  for (const { runId, reply } of runs.slice(3)) {
    for (const op of ["read", "resume"]) {
      expect(await reopened.send(op, { runId })).toMatchObject({
        state: "stopped",
        actions: [],
        diagnostic: { code: "incompatible-recovery" },
      });
    }
    expect(await reopened.send("respond", reply)).toHaveProperty("kind", "stale");
  }
  expect(issued).toEqual(["A!a", "B!a", "C!a"]);
});

it("checks nested grants on entry, in protected cleanup and after reopening a grandchild", async () => {
  const { open, database } = rig();
  const calls: string[] = [];
  const marker = "SECRET-HANDLER-KEY";
  function connect(tenant: string, deny?: string) {
    const host = configureFramework({
      database,
      *effects({ effects }) {
        yield* effects.provide(issue, (arg) => {
          calls.push(tenant + ":" + arg);
          if (!tenant) {
            throw new Error(marker);
          }
          return tenant + "-" + arg;
        });
      },
    });
    return open(
      {
        tools: [arrange],
        scope: tenant,
        revision: tenant,
        access: () => ({
          owner: "traveler",
          can: (permission, key) => permission !== "effect" || key !== deny,
        }),
      },
      host,
    );
  }
  const source = 'return arrange("trip")';
  const first = connect("first");
  const {
    receipt: { runId },
    snapshot,
  } = await first.execute(source);
  expect(snapshot.waits).toMatchObject([{ tool: "ticket", key: "approve" }]);
  expect(snapshot.activeChildren).toHaveLength(2);
  const reply = await first.answer(runId);
  const denied = connect("first", issueTicket.id);
  expect(await denied.send("respond", reply)).toHaveProperty("kind", "stale");
  const base = counts.transforms;
  const cleanup = 'workflow.scope(function() return 1 end,function() arrange("cleanup") end)';
  for (const program of [source, cleanup]) {
    const result = await denied.execute(program);
    expect(result.snapshot).toMatchObject({
      state: "stopped",
      waits: [],
      diagnostic: { code: "access-denied" },
    });
  }
  expect(counts.transforms).toBe(base);
  const second = connect("second");
  const other = await second.execute(source);
  expect(await second.send("respond", await second.answer(other.receipt.runId))).toMatchObject({
    snapshot: { value: { id: "second-trip!a" } },
  });
  expect(await connect("first").send("respond", reply)).toMatchObject({
    snapshot: { value: { id: "first-trip!a" } },
  });
  expect(calls).toEqual(["second:trip!a", "first:trip!a"]);
  expect(readFileSync(database).includes(Buffer.from(marker))).toBe(false);
});

it("does not treat stripped versioned evidence as proof of a legacy default", async () => {
  const { database, open, issued } = rig();
  const options = { tools: [arrange] };
  const app = open(options);
  const {
    receipt: { runId },
  } = await app.execute('return arrange("A")');
  const reply = await app.answer(runId);
  const db = new DatabaseSync(database);
  try {
    const execution = db.prepare("SELECT payload FROM sweatpants_executions WHERE tree=? AND id=?");
    const save = db.prepare("UPDATE sweatpants_executions SET payload=? WHERE tree=? AND id=?");
    const child = deserialize(execution.get(runId, reply.target.execution)!.payload as Uint8Array);
    const { parentId, requestId, binding } = child.parent;
    expect(binding).toEqual(expect.any(String));
    const keys = [runId, parentId, requestId];
    const parent = deserialize(execution.get(runId, parentId)!.payload as Uint8Array);
    const row = db
      .prepare("SELECT payload FROM sweatpants_requests WHERE tree=? AND execution=? AND request=?")
      .get(...keys)!;
    const boundary = deserialize(row.payload as Uint8Array);
    for (const link of [child.parent, parent.snapshot.children[0], boundary.children[0]]) {
      expect(link.binding).toBe(binding);
      delete link.binding;
    }
    save.run(serialize(parent), runId, parentId);
    save.run(serialize(child), runId, reply.target.execution);
    db.prepare(
      "UPDATE sweatpants_requests SET payload=? WHERE tree=? AND execution=? AND request=?",
    ).run(serialize(boundary), ...keys);
  } finally {
    db.close();
  }
  const next = open(options);
  const response = await next.send("respond", reply);
  expect(response).toMatchObject({
    accepted: true,
    snapshot: { state: "stopped", diagnostic: { code: "incompatible-recovery" } },
  });
  expect(issued).toEqual([]);
});

it("pins the route before a future branch, and recognizes receipts independently of routing", async () => {
  const { database, open } = rig();
  const issued: string[] = [];
  const installs: string[] = [];
  function deploy(policy: string, selection: string, revision = "deployment/1") {
    return open(
      { tools: [arrange, issueTicket], revision },
      configureFramework({
        database,
        routing: { fallback: "none", revision: policy },
        *effects({ effects }) {
          installs.push(policy);
          yield* effects.install(issueTicket, { kind: "owned", revision: selection });
          yield* effects.provide(issue, (key) => {
            issued.push(selection + ":" + key);
            return "T-" + key;
          });
        },
      }),
    );
  }
  const original = deploy("policy/1", "private/1");
  const source = 'ticket({route="first"}); return arrange("later")';
  const command = { commandId: "receipt", source };
  const { receipt } = await original.send("execute", command);
  const { runId } = receipt;
  const first = await original.answer(runId);
  const upgrade = deploy("policy/2", "private/2");
  const stopped = { state: "stopped", diagnostic: { code: "incompatible-recovery" } };
  const installed = [...installs];
  expect(await upgrade.send("execute", command)).toMatchObject({
    duplicate: true,
    receipt,
    snapshot: stopped,
  });
  expect(await upgrade.send("respond", first)).toHaveProperty("kind", "stale");
  expect(await upgrade.send("resume", { runId })).toMatchObject(stopped);
  expect(
    await deploy("policy/1", "private/2", "deployment/2").send("read", { runId }),
  ).toMatchObject(stopped);
  expect(installs).toEqual(installed);
  expect(await original.send("respond", first)).toMatchObject({
    accepted: true,
    snapshot: { state: "waiting" },
  });
  const later = await original.answer(runId);
  const before = [...installs];
  expect(await upgrade.send("respond", first)).toMatchObject({
    accepted: true,
    duplicate: true,
    snapshot: stopped,
  });
  expect(installs).toEqual(before);
  // Even a deployment which failed to bump the host revision cannot redirect a pinned link.
  const changed = deploy("policy/1", "private/2");
  expect(await changed.send("respond", later)).toMatchObject({ accepted: true, snapshot: stopped });
  expect(issued).toEqual(["private/1:first!a"]);
  expect(await original.send("respond", later)).toMatchObject({ duplicate: true });
  expect(await original.send("resume", { runId })).toMatchObject({
    state: "completed",
    value: { id: "T-later!a" },
  });
  expect(issued).toEqual(["private/1:first!a", "private/1:later!a"]);
  expect(JSON.stringify(await original.send("read", { runId }))).not.toContain("private/1");
});

it("uses only explicit simulated routes and real simulated participant grants", async () => {
  const { database, open, issued } = rig();
  const simulated: string[] = [];
  function rehearsal(selection: boolean) {
    return open(
      { tools: [arrange], revision: selection ? "installed" : "missing" },
      configureFramework({
        database,
        simulation: { responders: [issueTicket.elicits.approve] },
        routing: { fallback: "none", revision: "simulation/1" },
        *effects({ effects }) {
          if (selection) {
            yield* effects.install(issueTicket, { kind: "owned", revision: "simulated/1" });
          }
          yield* effects.provide(issue, (key) => {
            simulated.push(key);
            return "T-" + key;
          });
        },
      }),
    );
  }
  const source = 'return arrange("A")';
  const before = counts.transforms;
  expect(await rehearsal(false).execute(source)).toMatchObject({
    snapshot: {
      state: "stopped",
      mode: "simulation",
      waits: [],
      diagnostic: { code: "missing-binding" },
    },
  });
  expect(counts.transforms).toBe(before);
  const host = rehearsal(true);
  const {
    receipt: { runId },
    snapshot,
  } = await host.execute(source, null, "shared");
  expect(snapshot).toMatchObject({ state: "waiting", mode: "simulation" });
  const reply = await host.answer(runId);
  const normal = open({ tools: [arrange] });
  const other = await normal.execute(source, null, "shared");
  expect(other.receipt.runId).not.toBe(runId);
  expect(await normal.send("respond", reply)).toHaveProperty("kind", "not-found");
  const resumed = rehearsal(true);
  expect(await resumed.answer(runId)).toEqual(reply);
  expect(await resumed.send("respond", reply)).toMatchObject({
    snapshot: { state: "completed", value: { id: "T-A!a" } },
  });
  expect(simulated).toEqual(["A!a"]);
  expect(issued).toEqual([]);
});

it("denies observer actions, revoked calls and cross-mode grants without disclosing authority", async () => {
  const { open, issued, database } = rig();
  let observer = false;
  let allowed = true;
  const owner = open({
    access: () => ({
      owner: "travel",
      can: (permission) => {
        if (observer) {
          return permission === "read" || permission === "visible";
        }
        return permission !== "call" || allowed;
      },
    }),
  });
  const source = 'return ticket({route="A"})';
  const {
    receipt: { runId },
  } = await owner.execute(source, null, "normal");
  const delivery = await owner.answer(runId);
  observer = true;
  const snapshot = await owner.send("read", { runId });
  expect(snapshot).toMatchObject({ state: "waiting", actions: [] });
  for (const field of ["source", "input", "grant", "checkpoint", "resolutionId"]) {
    expect(JSON.stringify(snapshot)).not.toContain('"' + field + '"');
  }
  for (const op of ["interactions", "respond", "resume", "cancel"]) {
    const payload =
      op === "respond" ? delivery : op === "cancel" ? { runId, reason: "late" } : { runId };
    expect(await owner.send(op, payload)).toHaveProperty("kind", "forbidden");
  }
  observer = false;
  allowed = false;
  expect(await owner.send("read", { runId })).toMatchObject({
    state: "stopped",
    diagnostic: { code: "access-denied" },
  });
  expect(await owner.send("respond", delivery)).toHaveProperty("kind", "stale");
  const simulation = open(
    { mode: "simulation", access: () => ({ owner: "travel", can: () => true }) },
    configureFramework({ database, simulation: { responders: [issueTicket.elicits.approve] } }),
  );
  const sim = await simulation.execute(source, null, "normal");
  expect(sim.receipt.runId).not.toBe(runId);
  expect(await simulation.send("respond", delivery)).toHaveProperty("kind", "not-found");
  expect(
    await simulation.send("respond", { ...delivery, runId: sim.receipt.runId }),
  ).toHaveProperty("kind", "stale");
  const reply = await simulation.answer(sim.receipt.runId);
  expect(await simulation.send("respond", reply)).toMatchObject({
    snapshot: { state: "stopped", diagnostic: { code: "missing-binding" } },
  });
  expect(issued).toEqual([]);
  allowed = true;
  expect(await owner.send("respond", delivery)).toMatchObject({ snapshot: { state: "completed" } });
  expect(issued).toEqual(["A!a"]);
});

it("refuses a mislabeled framework and stops before each absent simulation binding", async () => {
  const { database, open, issued } = rig();
  expect(() => open({ mode: "simulation" })).toThrow(/mode/);
  const host = configureFramework({ database, simulation: { responders: [] } });
  expect(() => open({ mode: "normal" }, host)).toThrow(/mode/);
  const noTraveler = open({}, host);
  const stopped = {
    snapshot: {
      mode: "simulation",
      state: "stopped",
      diagnostic: { code: "missing-binding" },
      actions: [],
      waits: [],
    },
  };
  expect(await noTraveler.execute('return ticket({route="A"})')).toMatchObject(stopped);
  const source = 'return advise({prompt="Travel tip"})';
  const options = { tools: [advise] };
  expect(await open(options, host).execute(source)).toMatchObject(stopped);
  const prompts: string[] = [];
  const noDecision = configureFramework({
    database,
    simulation: { responders: [advise.elicits.approve] },
    *sample({ prompt }) {
      prompts.push(prompt);
      return { ok: true, value: { text: "Pack light." } };
    },
  });
  expect(await open(options, noDecision).execute(source)).toMatchObject(stopped);
  expect(prompts).toEqual(["Travel tip!"]);
  expect(issued).toEqual([]);
});

it("keeps the last exchange across reopen and cancels an already protected wait", async () => {
  const { open, issued } = rig();
  const options = { limits: { body: 2, cleanup: 1 } };
  const first = open(options);
  const {
    receipt: { runId },
  } = await first.execute('ticket({route="A"}) discover({query=""}) return ticket({route="over"})');
  const next = open(options);
  const exhausted = await next.send("respond", await first.answer(runId));
  expect(exhausted.snapshot).toMatchObject({ state: "failed", diagnostic: { code: "limit" } });
  expect(exhausted.snapshot.progress.at(-1)).toMatchObject({ action: "discover" });
  const run = await next.execute(
    'workflow.scope(function() return 1 end,function() ticket({route="cleanup"}) end) return ticket({route="forbidden"})',
  );
  const prompt = await next.answer(run.receipt.runId);
  const cancel = { runId: prompt.runId, reason: "requested" };
  expect(await next.send("cancel", cancel)).toMatchObject({
    state: "waiting",
    cancellationReason: "requested",
  });
  expect(await next.answer(prompt.runId)).toEqual(prompt);
  expect(await next.send("respond", prompt)).toMatchObject({
    snapshot: { state: "cancelled", reason: "requested" },
  });
  expect(issued).toEqual(["A!a", "cleanup!a"]);
});

it("does not mistake identical function text for proof of the installed service", async () => {
  const { open, database } = rig();
  const sent: string[] = [];
  function deploy(provider: string, revision?: string) {
    const host = configureFramework({
      database,
      *effects({ effects }) {
        yield* effects.provide(issue, () => {
          sent.push(provider);
          return "T-" + provider;
        });
      },
    });
    return open({ revision }, host);
  }
  const source = 'return ticket({route="A"})';
  const first = deploy("first");
  const original = await first.execute(source, null, "same");
  const reply = await first.answer(original.receipt.runId);
  const other = deploy("other");
  const retry = await other.execute(source, null, "same");
  expect(retry).toMatchObject({
    duplicate: true,
    receipt: original.receipt,
    snapshot: {
      state: "stopped",
      diagnostic: { code: "incompatible-recovery" },
      actions: [],
    },
  });
  expect(await other.send("respond", reply)).toHaveProperty("kind", "stale");
  expect(sent).toEqual([]);
  expect(await first.send("respond", reply)).toMatchObject({
    snapshot: { value: { id: "T-first" } },
  });
});

it("returns a loader fault, not a source rejection or a new receipt", async () => {
  const { open } = rig();
  const brokenLoader = open({ language: lua({ project, wasm: new URL("missing.wasm", project) }) });
  const reply = await brokenLoader.execute("return 1");
  expect(reply).toMatchObject({ kind: "host-error", diagnostic: { code: "host-error" } });
  expect(reply).not.toHaveProperty("runId");
});

it("binds one submission per owner, scope and mode even across an upgrade", async () => {
  const { open, database } = rig();
  const normal = open();
  const source = "return input";
  const responses = await Promise.all([
    normal.execute(source, { a: 1, b: 2 }, "one"),
    normal.execute(source, { b: 2, a: 1 }, "one"),
  ]);
  expect(responses.map((r) => r.duplicate).sort()).toEqual([false, true]);
  const { runId } = responses[0].receipt;
  expect(responses[1].receipt.runId).toBe(runId);
  expect(await normal.execute(source + " ", { a: 1, b: 2 }, "one")).toHaveProperty(
    "kind",
    "conflict",
  );
  expect(await normal.execute(source, { a: 1, b: 3 }, "one")).toHaveProperty("kind", "conflict");
  const another = await normal.execute(source, { a: 1, b: 2 }, "fresh");
  expect(another.receipt.runId).not.toBe(runId);
  const omitted = await normal.send("execute", { source, commandId: "empty" });
  expect(await normal.execute(source, null, "empty")).toMatchObject({
    duplicate: true,
    receipt: omitted.receipt,
  });
  await normal.execute(source, ["A", "B"], "array");
  expect(await normal.execute(source, ["B", "A"], "array")).toHaveProperty("kind", "conflict");
  const pending = await normal.execute('return ticket({route="A"})', null, "pending");
  const newer = open({ revision: "next" });
  expect(await newer.execute('return ticket({route="A"})', null, "pending")).toMatchObject({
    duplicate: true,
    receipt: pending.receipt,
    snapshot: { state: "stopped", diagnostic: { code: "incompatible-recovery" }, actions: [] },
  });
  for (const foreign of [
    open({ mode: "simulation" }, configureFramework({ database, simulation: { responders: [] } })),
    open({ scope: "foreign" }),
    open({ access: () => ({ owner: "other", can: () => true }) }),
  ]) {
    expect(await foreign.send("read", { runId })).toHaveProperty("kind", "not-found");
    expect((await foreign.execute(source, null, "one")).receipt.runId).not.toBe(runId);
  }
});

it("can lose the owner at admission without minting another run or driving a retry", async () => {
  const { open, configure } = rig();
  const host = configure();
  const interrupted = open(
    {},
    {
      ...host,
      storage: {
        ...host.storage,
        *acquire(...args) {
          const store = yield* host.storage.acquire(...args);
          return {
            ...store,
            *resolve(request) {
              const result = yield* store.resolve(request);
              if (result.ok) {
                throw new Error("lost after admission");
              }
              return result;
            },
          };
        },
      },
    },
  );
  const source = 'return ticket({route="A"})';
  const initial = counts.transforms;
  expect(await interrupted.execute(source, null, "lost")).toHaveProperty("kind", "host-error");
  const app = open();
  const duplicate = await app.execute(source, null, "lost");
  const { runId } = duplicate.receipt;
  expect(duplicate).toMatchObject({
    duplicate: true,
    snapshot: { state: "pending", waits: [], actions: ["resume"] },
  });
  expect(await app.send("read", { runId })).toEqual(duplicate.snapshot);
  expect(counts.transforms).toBe(initial);
  expect(await app.send("resume", { runId })).toMatchObject({ state: "waiting" });
  expect(counts.transforms).toBe(initial + 1);
});

it("uses the original grant and wire value after a committed reply loses its owner", async () => {
  const { configure, open, issued } = rig();
  const host = configure();
  // Decorate only the commit boundary. Leave request, validation and SQLite on the real path.
  const storage: Host["storage"] = {
    ...host.storage,
    *acquire(...args) {
      const store = yield* host.storage.acquire(...args);
      return {
        ...store,
        open() {
          const journal = store.open();
          return {
            ...journal,
            *openDescendantInteractions(id) {
              const child = yield* journal.openDescendantInteractions(id);
              const { responses } = child.journal;
              return {
                ...child,
                journal: {
                  ...child.journal,
                  responses: {
                    ...responses,
                    *resolve(candidate, expected, value) {
                      yield* responses.resolve(candidate, expected, value);
                      throw new Error("owner interrupted after commit");
                    },
                  },
                },
              };
            },
          };
        },
      };
    },
  };
  const first = open({}, { ...host, storage });
  const {
    receipt: { runId },
  } = await first.execute('return ticket({route="A"})');
  const delivery = await first.answer(runId);
  expect(await first.send("respond", delivery)).toMatchObject({ kind: "host-error", runId });
  const { send } = open();
  expect(await send("read", { runId })).toMatchObject({ state: "pending", waits: [] });
  expect(await send("respond", delivery)).toMatchObject({ duplicate: true });
  const tighter = open({ limits: { requestBytes: 120 } });
  expect(await tighter.send("respond", delivery)).toMatchObject({
    accepted: true,
    duplicate: true,
    snapshot: { state: "stopped" },
  });
  expect(issued).toEqual([]);
  expect(
    await send("respond", { ...delivery, outcome: { ok: true, value: { code: "a" } } }),
  ).toHaveProperty("kind", "conflict");
  expect(issued).toEqual([]);
  expect(await send("resume", { runId })).toMatchObject({
    state: "completed",
    value: { id: "T-A!a" },
  });
  expect(issued).toEqual(["A!a"]);
});

it("keeps an uncaught malformed result terminal after issuance, without retrying a tool", async () => {
  const { open, issued } = rig();
  const first = open();
  const {
    receipt: { runId },
  } = await first.execute('return ticket({route="wrong"})');
  const { snapshot } = await first.send("respond", await first.answer(runId));
  expect(snapshot).toMatchObject({
    state: "failed",
    diagnostic: { code: "invalid-result" },
    actions: [],
  });
  expect(snapshot.progress).toContainEqual(
    expect.objectContaining({ action: "issue", outcome: "accepted" }),
  );
  const again = open();
  expect(await again.send("read", { runId })).toEqual(snapshot);
  expect(await again.send("resume", { runId })).toEqual(snapshot);
  expect(issued).toEqual(["wrong!a"]);
});

it("delivers policy refusals as safe Lua call failures without exposing provider detail", async () => {
  const { open, database } = rig();
  const prompts: string[] = [];
  const host = configureFramework({
    database,
    *sample({ prompt }) {
      prompts.push(prompt);
      return { ok: false, error: { code: "denied", message: "private provider policy" } };
    },
  });
  const app = open({ tools: [advise] }, host);
  const result = await app.execute(
    'local ok,e=pcall(advise,{prompt="Private"}) return {ok,e.code,e.message}',
  );
  expect(result.snapshot).toMatchObject({
    state: "completed",
    value: [false, "call-failed", "The tool failed."],
  });
  expect(JSON.stringify(result)).not.toContain("private provider policy");
  expect(prompts).toEqual(["Private!"]);
});

it("keeps confirmed issuance after invalid output and never repeats accepted validators", async () => {
  const { open, issued } = rig();
  let app = open();
  const {
    receipt: { runId },
  } = await app.execute(
    'local ok,e=pcall(ticket,{route="A",bad=true}) local b=ticket({route="B"}) return {e.code,b.id}',
  );
  const base = counts.transforms;
  const { snapshot } = await app.send("respond", await app.answer(runId));
  expect(snapshot.progress).toContainEqual(
    expect.objectContaining({ action: "issue", outcome: "accepted" }),
  );
  expect(counts.transforms).toBe(base + 1);
  app = open();
  expect(await app.send("respond", await app.answer(runId))).toMatchObject({
    snapshot: { value: ["invalid-result", "T-B!a"] },
  });
  expect(counts.transforms).toBe(base + 1);
  expect(issued).toEqual(["A!a", "B!a"]);
});

it("drains protected waits and keeps separate cleanup and body budgets", async () => {
  const { open, issued } = rig();
  const options = { limits: { body: 1, cleanup: 1 } };
  let app = open(options);
  const {
    receipt: { runId },
  } = await app.execute(
    'return workflow.scope(function() return ticket({route="A"}) end,function() ticket({route="repair"}) end)',
  );
  const late = await app.answer(runId);
  expect(await app.send("cancel", { runId, reason: "stop" })).toMatchObject({
    state: "waiting",
    cancellationReason: "stop",
    waits: [{ phase: "cleanup" }],
  });
  expect(await app.send("respond", late)).toHaveProperty("kind", "stale");
  const repair = await app.answer(runId);
  await app.send("cancel", { runId, reason: "ignore" });
  app = open(options);
  expect(await app.answer(runId)).toEqual(repair);
  expect(await app.send("respond", repair)).toMatchObject({
    snapshot: { state: "cancelled", reason: "stop" },
  });
  expect(issued).toEqual(["repair!a"]);
  const exhausted = await app.execute(
    'return workflow.scope(function() discover({query=""}) return pcall(echo,{text="over"}) end,function() ticket({route="cleanup"}) end)',
  );
  expect(exhausted.snapshot).toMatchObject({ state: "waiting", waits: [{ phase: "cleanup" }] });
  expect(await app.send("respond", await app.answer(exhausted.receipt.runId))).toMatchObject({
    snapshot: { state: "failed", diagnostic: { code: "limit" } },
  });
  const failing = await app.execute(
    'return workflow.scope(function() ticket({route="A"}) end,function() error("PRIVATE EXCEPTION") end)',
  );
  const reason = { runId: failing.receipt.runId, reason: "stop" };
  const cancelled = await app.send("cancel", reason);
  expect(cancelled).toMatchObject({
    state: "cancelled",
    reason: "stop",
    failure: { code: "cleanup-failed" },
    actions: [],
  });
  expect(JSON.stringify(cancelled.failure)).not.toContain("PRIVATE EXCEPTION");
  expect(await app.send("resume", { runId: reason.runId })).toEqual(cancelled);
  const extra = await app.execute(
    'return workflow.scope(function() ticket({route="A"}) end,function() discover({query=""}) discover({query=""}) end)',
  );
  expect(await app.send("cancel", { runId: extra.receipt.runId, reason: "stop" })).toMatchObject({
    state: "cancelled",
    failure: { code: "limit" },
  });
});

it("stops on a lost airline response even under pcall and after reopen", async () => {
  const { open, database } = rig();
  const ledger: string[] = [];
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((notify) => {
      resolve = notify;
    });
    return { promise, resolve };
  }
  const committed = barrier();
  const cut = barrier();
  onTestFinished(() => {
    cut.resolve();
  });
  const airline = createServer(async (request, response) => {
    let route = "";
    for await (const chunk of request) {
      route += chunk;
    }
    ledger.push(route);
    committed.resolve();
    await cut.promise;
    response.destroy();
  });
  airline.listen(0, "127.0.0.1");
  await once(airline, "listening");
  onTestFinished(async () => {
    airline.close();
    await once(airline, "close");
  });
  const address = airline.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected loopback server");
  }
  const url = "http://127.0.0.1:" + address.port;
  function connect() {
    const host = configureFramework({
      database,
      *effects({ effects }) {
        yield* effects.install(issue, function* (route) {
          const value = yield* host.runtime.fromPromise((signal) =>
            fetch(url, { signal, method: "POST", body: route }).then((response) => response.text()),
          );
          return { ok: true, value };
        });
      },
    });
    return open({}, host);
  }
  let app = connect();
  const {
    receipt: { runId },
  } = await app.execute('pcall(ticket,{route="A"}) return "success"');
  const delivery = await app.answer(runId);
  const stopped = {
    state: "stopped",
    diagnostic: { code: "uncertain-effect", message: expect.stringContaining("issue") },
    actions: [],
  };
  const responding = app.send("respond", delivery);
  await committed.promise;
  try {
    expect(await app.send("cancel", { runId, reason: "too late" })).toHaveProperty(
      "kind",
      "conflict",
    );
    // Busy excludes another advance, not independent recognition of an accepted reply.
    expect(await app.send("respond", delivery)).toMatchObject({
      accepted: true,
      duplicate: true,
      snapshot: { state: "pending", actions: [] },
    });
    expect(await app.send("read", { runId })).toMatchObject({ state: "pending", actions: [] });
  } finally {
    cut.resolve();
  }
  expect(await responding).toMatchObject({ accepted: true, snapshot: stopped });
  app = connect();
  expect(await app.send("read", { runId })).toMatchObject(stopped);
  expect(await app.send("resume", { runId })).toMatchObject(stopped);
  expect(await app.send("respond", delivery)).toMatchObject({ duplicate: true, snapshot: stopped });
  expect(ledger).toEqual(["A!a"]);
});
