import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { build } from "vite";
import { configureFramework } from "@sweatpan.ts/agent/infrastructure";
import { createEnvironment, lua } from "@sweatpan.ts/codemode/node";
import { toolContracts } from "@sweatpan.ts/codemode/build";
import { portable } from "@sweatpan.ts/core/portable";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { forEachRuntime } from "../runtime/assembly.ts";
import { arrange, counts, issue } from "../../examples/programs/tools.ts";

const project = join(import.meta.dirname, "../../examples/programs/tsconfig.json");
type App = ReturnType<typeof createEnvironment>;
function directory(parent = tmpdir()) {
  const path = mkdtempSync(join(parent, ".paired-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function send(app: App, operation: string, data: unknown) {
  const response = await app.fetch(
    new Request("http://test/" + operation, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  );
  return response.json();
}

it("pairs the actual server declarations with an independently verified contract asset", async () => {
  const root = join(import.meta.dirname, "../../../../../apps/yo-workflow-v2");
  const outDir = directory(root);
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [toolContracts(join(root, "tsconfig.json"))],
    ssr: { external: true },
    build: { ssr: "src/server.ts", outDir, target: "node24" },
  });
  if (!("output" in output)) {
    throw new Error("Missing server output");
  }
  const server = output.output.find((file) => file.type === "chunk" && file.isEntry);
  if (!server || server.type !== "chunk") {
    throw new Error("Missing server entry");
  }
  expect(server.code).not.toMatch(/typescript-api|tsconfig\.json|tool-build|codemode\/build/);
  const { createTrips } = await import(/* @vite-ignore */ join(outDir, server.fileName));
  const database = join(outDir, "trips.sqlite");
  const asset = join(outDir, "contracts.json");
  const text = readFileSync(asset, "utf8");
  const app = createTrips(database);
  const command = { commandId: "paired", source: "return describe({names={'summarize_trip'}})" };
  const { snapshot, receipt } = await send(app, "execute", command);
  expect(snapshot).toMatchObject({
    state: "completed",
    value: { items: [{ name: "summarize_trip" }] },
  });
  for (const mutate of [
    (artifact: Record<string, any>) => {
      artifact.version++;
    },
    (artifact: Record<string, any>) => {
      artifact.revision = "other";
    },
    (artifact: Record<string, any>) => {
      delete artifact.tools.summarize_trip;
    },
    (artifact: Record<string, any>) => {
      artifact.tools.summarize_trip.result.properties.review.type = "string";
    },
  ]) {
    const artifact = JSON.parse(text);
    mutate(artifact);
    writeFileSync(asset, JSON.stringify(artifact));
    expect(() => createTrips(database)).toThrow(/missing or stale portable contract/);
  }
  rmSync(asset);
  expect(() => createTrips(database)).toThrow(/missing or unreadable/);
  writeFileSync(asset, text);
  expect(await send(createTrips(database), "execute", command)).toMatchObject({
    duplicate: true,
    receipt,
  });
});

async function airline() {
  const ledger: string[] = [];
  const pending = new Map<string, (res: ServerResponse) => void>();
  const server = createServer(async (request, response) => {
    let route = "";
    for await (const chunk of request) {
      route += chunk;
    }
    const key = request.url + ":" + route;
    ledger.push(key);
    const deliver = pending.get(key);
    if (!deliver) {
      response.writeHead(409).end();
      return;
    }
    pending.delete(key);
    deliver(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
    expect(pending.size).toBe(0);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a loopback listener");
  }
  return {
    url: "http://127.0.0.1:" + address.port,
    ledger,
    issueFor(key: string) {
      return new Promise<ServerResponse>((resolve) => pending.set(key, resolve));
    },
  };
}

forEachRuntime((runtime) => {
  it("reopens scoped native descendants on " + runtime.name, async () => {
    const peer = await airline();
    const database = join(directory(), "journal.sqlite");
    const before = counts.transforms;
    function open(scope: string) {
      return createEnvironment(
        {
          runtime,
          storage: sqliteToolStorage(runtime, () => new DatabaseSync(database)),
          implementation: scope,
          *effects({ effects }) {
            yield* effects.install(issue, function* (route) {
              const value = yield* runtime.fromPromise(async (signal) => {
                const response = await fetch(peer.url + "/" + scope, {
                  method: "POST",
                  body: route,
                  signal,
                });
                return response.text();
              });
              return { ok: true, value };
            });
          },
        },
        { scope, revision: "airline-v1", language: lua({ project }), tools: [arrange] },
      );
    }
    for (const scope of ["east", "west"]) {
      const app = open(scope);
      const { receipt, snapshot } = await send(app, "execute", {
        commandId: "trip",
        source: 'return arrange("A")',
      });
      expect(snapshot).toMatchObject({ state: "waiting", waits: [{ key: "approve" }] });
      const { runId } = receipt;
      const [{ target, grant }] = await send(app, "interactions", { runId });
      const reopened = open(scope);
      expect(await send(reopened, "interactions", { runId })).toMatchObject([{ target, grant }]);
      const request = peer.issueFor("/" + scope + ":A!b");
      const delivery = send(reopened, "respond", {
        runId,
        target,
        grant,
        outcome: { ok: true, value: { code: "B" } },
      });
      const captured = await Promise.race([
        request,
        delivery.then((value) => {
          throw new Error(JSON.stringify(value));
        }),
      ]);
      captured.end("T-" + scope);
      expect(await delivery).toMatchObject({
        accepted: true,
        snapshot: { state: "completed", value: { id: "T-" + scope } },
      });
    }
    expect(peer.ledger).toEqual(["/east:A!b", "/west:A!b"]);
    expect(counts.transforms - before).toBe(2);
  });
});

// A one-expression language: '@name' calls that function with the submitted input.
// It has no dependency on Lua, the host registry or reply delivery.
function expression(revision: string): ReturnType<typeof lua>["adapter"] {
  return {
    language: "expression",
    failureConvention: "Return the call outcome.",
    fingerprint: () => revision,
    failure: () => undefined,
    checkName(id, name) {
      if (!name.includes("-")) {
        throw new Error(id + ": expected a dashed name");
      }
    },
    bind(names) {
      return {
        identity: names.join(","),
        operations: ["@"],
        limits: { authorBytes: 128 },
        *validate(_, source) {
          if (!source.startsWith("@")) {
            return { code: "syntax", message: "Start with @", span: { start: 0, end: 1 } };
          }
          return undefined;
        },
        *prepare(_, source, input) {
          return {
            *acquire() {
              return {
                *start() {
                  return { kind: "suspended", request: { effect: source.slice(1), input } };
                },
                *resume(outcome) {
                  if (!outcome.ok || !portable(outcome.value)) {
                    throw new Error("Unexpected delivery");
                  }
                  return { kind: "completed", value: { state: "completed", value: outcome.value } };
                },
                *close() {},
              };
            },
          };
        },
      };
    },
  };
}

it("substitutes language behavior, not authority or deployment identity", async () => {
  const database = join(directory(), "expr.sqlite");
  const { selectRoute } = await import("../../examples/programs/tools.ts");
  function open(adapter = expression("v1")) {
    return createEnvironment(configureFramework({ database }), {
      revision: "routes/1",
      tools: [selectRoute],
      language: { adapter, project },
    });
  }
  expect(() => open(lua().adapter)).toThrow(/invalid or reserved Lua name/);
  const app = open();
  const command = { commandId: "select", source: "@select-route", input: "A" };
  expect(await send(app, "execute", { ...command, source: "?" })).toMatchObject({
    kind: "rejected",
    diagnostic: { span: { start: 0, end: 1 } },
  });
  const { receipt, snapshot } = await send(app, "execute", command);
  expect(snapshot).toMatchObject({ state: "waiting" });
  const { runId } = receipt;
  const [{ target, grant }] = await send(app, "interactions", { runId });
  const delivery = { runId, target, grant, outcome: { ok: true, value: { code: "YES" } } };
  const changed = open(expression("v2"));
  expect(await send(changed, "execute", command)).toMatchObject({
    duplicate: true,
    receipt,
    snapshot: { state: "stopped", diagnostic: { code: "incompatible-recovery" } },
  });
  expect(await send(changed, "respond", delivery)).toHaveProperty("kind", "stale");
  const reopened = open();
  expect(await send(reopened, "respond", delivery)).toMatchObject({
    accepted: true,
    snapshot: { state: "completed", value: { ok: true, value: "yes" } },
  });
  expect(await send(changed, "respond", delivery)).toMatchObject({
    accepted: true,
    duplicate: true,
  });
  expect(
    await send(app, "execute", { ...command, commandId: "private", source: "@tickets/confirm" }),
  ).toMatchObject({
    snapshot: { state: "completed", value: { ok: false, error: { code: "access-denied" } } },
  });
});
