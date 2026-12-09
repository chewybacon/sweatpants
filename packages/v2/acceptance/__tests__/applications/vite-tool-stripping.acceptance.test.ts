import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as viteBuild, type Rollup } from "vite";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createToolHost, defineTool } from "@sweatpan.ts/tools";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { sweatpants } from "@sweatpan.ts/vite";
import { stripToolModule, SweatpantsTransformError } from "@sweatpan.ts/vite/internal";
import { forEachRuntime } from "../runtime/assembly.ts";

const acceptanceRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixtureBase = fileURLToPath(new URL("../../.vite-test-tmp-", import.meta.url));

function makeFixtureDir(prefix: string): string {
  const dir = mkdtempSync(`${fixtureBase}${prefix}`);
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("strips server-only imports, local helpers, capabilities, sampling, and bodies in client Vite builds while preserving them in SSR builds", async () => {
  const dir = makeFixtureDir("vite-strip-");
  const serverHelperPath = join(dir, "server-secret.ts");
  const toolPath = join(dir, "secret-tool.ts");
  const clientEntryPath = join(dir, "client-entry.ts");

  writeFileSync(
    serverHelperPath,
    [
      'import { randomInt } from "node:crypto";',
      'export const SERVER_BANNER = "SUPER_SECRET_SERVER_LOGIC";',
      "export function rollSecret(max: number): number {",
      "  return randomInt(max);",
      "}",
    ].join("\n"),
  );

  writeFileSync(
    toolPath,
    [
      'import { z } from "zod";',
      'import { defineEffect, defineTool, reject } from "@sweatpan.ts/agent";',
      'import { rollSecret, SERVER_BANNER } from "./server-secret.ts";',
      "",
      "const formatSecret = (n: number) => `${SERVER_BANNER}:${rollSecret(n)}`;",
      "",
      "const fetchAudit = defineEffect({",
      '  key: "fixture/vite/audit/1",',
      "  context: z.string(),",
      "  response: z.string(),",
      "});",
      "",
      "export const approveAction = defineEffect({",
      '  key: "fixture/vite/approve/1",',
      "  context: z.object({ label: z.string() }),",
      "  response: z.object({ ok: z.boolean() }),",
      '  resolve: (_ctx, reply) => (reply.ok ? "approved" : reject("User declined")),',
      "});",
      "",
      "export const resultSchema = z.object({ summary: z.string() });",
      "",
      "function* runSecretTool(input: { max: number }, ctx: any) {",
      "  const secret = formatSecret(input.max);",
      "  const audit = yield* ctx.call.audit(secret);",
      '  const approved = yield* ctx.ask.approve({ label: "Confirm" });',
      '  const note = yield* ctx.sample({ prompt: "Summarize" });',
      "  return { summary: `${audit}:${approved}:${note}` };",
      "}",
      "",
      'export const secretTool = defineTool("fixture/vite/secret/1")',
      '  .named("secret_tool")',
      '  .description("Server tool with Node-only helper")',
      "  .parameters(z.object({ max: z.number().int().min(1) }))",
      "  .capabilities({ audit: fetchAudit })",
      "  .elicits({ approve: approveAction })",
      "  .result(resultSchema)",
      "  .samples()",
      "  .execute(runSecretTool);",
    ].join("\n"),
  );

  writeFileSync(
    clientEntryPath,
    [
      'import { defineToolUI } from "@sweatpan.tsx/chat";',
      'import { secretTool } from "./secret-tool.ts";',
      "export const ui = defineToolUI(secretTool, {});",
      "export const contract = secretTool;",
    ].join("\n"),
  );

  // 1. Client build: must succeed (even though server-secret.ts imports node:crypto!)
  // and emit zero server bodies, capabilities, or Node/agent modules.
  const clientOutDir = join(dir, "dist-client");
  const clientResult = (await viteBuild({
    root: acceptanceRoot,
    logLevel: "silent",
    plugins: [sweatpants()],
    resolve: { conditions: ["development"] },
    build: {
      outDir: clientOutDir,
      minify: false,
      lib: {
        entry: clientEntryPath,
        formats: ["es"],
        fileName: "client",
      },
      rollupOptions: {
        external: ["react", "react/jsx-runtime"],
      },
    },
  })) as Rollup.RollupOutput[];

  const clientChunks = clientResult.flatMap((out) =>
    out.output.filter((item): item is Rollup.OutputChunk => item.type === "chunk"),
  );
  const clientModuleIds = clientChunks.flatMap((chunk) => Object.keys(chunk.modules));
  const clientCode = clientChunks.map((chunk) => chunk.code).join("\n");

  expect(clientModuleIds.some((id) => id.includes("server-secret.ts"))).toBe(false);
  expect(clientModuleIds.some((id) => id.includes("packages/v2/agent/"))).toBe(false);
  expect(clientCode).not.toContain("SUPER_SECRET_SERVER_LOGIC");
  expect(clientCode).not.toContain("node:crypto");
  expect(clientCode).not.toContain("runSecretTool");
  expect(clientCode).not.toContain("fetchAudit");
  expect(clientCode).not.toContain("ctx.sample");
  expect(clientCode).not.toContain("formatSecret");

  // Load the real emitted client bundle and verify contract metadata & resultSchema work.
  const clientModule = (await import(pathToFileURL(join(clientOutDir, "client.js")).href)) as {
    contract: {
      id: string;
      name?: string;
      description?: string;
      elicits: Record<string, { id: string }>;
      resultSchema?: { "~standard": { validate(value: unknown): unknown } };
      body?: unknown;
    };
    ui: { program: string };
  };
  expect(clientModule.contract.id).toBe("fixture/vite/secret/1");
  expect(clientModule.contract.name).toBe("secret_tool");
  expect(clientModule.contract.description).toBe("Server tool with Node-only helper");
  expect(Object.keys(clientModule.contract.elicits)).toEqual(["approve"]);
  expect(clientModule.contract.elicits.approve?.id).toBe("fixture/vite/approve/1");
  expect(clientModule.contract.resultSchema).toBeDefined();
  expect("body" in clientModule.contract).toBe(false);
  expect(clientModule.ui.program).toBe("fixture/vite/secret/1");

  // 2. SSR build: must retain the full executable tool, capabilities, and server helper.
  const serverOutDir = join(dir, "dist-server");
  await viteBuild({
    root: acceptanceRoot,
    logLevel: "silent",
    plugins: [sweatpants()],
    resolve: { conditions: ["development"] },
    build: {
      ssr: toolPath,
      outDir: serverOutDir,
      minify: false,
      rollupOptions: {
        output: { format: "es", entryFileNames: "server.mjs" },
      },
    },
  });

  const serverModule = (await import(pathToFileURL(join(serverOutDir, "server.mjs")).href)) as {
    secretTool: {
      id: string;
      body: unknown;
      capabilities: Record<string, { id: string }>;
      elicits: Record<string, { id: string }>;
      resultSchema?: unknown;
    };
  };
  expect(serverModule.secretTool.id).toBe("fixture/vite/secret/1");
  expect(typeof serverModule.secretTool.body).toBe("function");
  expect(Object.keys(serverModule.secretTool.capabilities).sort()).toEqual(["audit", "sample"]);
  expect(Object.keys(serverModule.secretTool.elicits)).toEqual(["approve"]);
  expect(serverModule.secretTool.resultSchema).toBeDefined();
});

it("fails fast on side-effect imports and incomplete defineTool chains in client builds", async () => {
  const dir = makeFixtureDir("vite-strip-errors-");

  const sideEffectTool = join(dir, "side-effect-tool.ts");
  writeFileSync(join(dir, "init-db.ts"), "globalThis.__bad = true;\n");
  writeFileSync(
    sideEffectTool,
    [
      'import { z } from "zod";',
      'import { defineTool } from "@sweatpan.ts/tools";',
      'import "./init-db.ts";',
      'export const tool = defineTool("fixture/bad/1").parameters(z.object({})).execute(function* () { return 1; });',
    ].join("\n"),
  );

  await expect(
    viteBuild({
      root: acceptanceRoot,
      logLevel: "silent",
      plugins: [sweatpants()],
      resolve: { conditions: ["development"] },
      build: {
        write: false,
        lib: { entry: sideEffectTool, formats: ["es"] },
      },
    }),
  ).rejects.toThrow(/side-effect import/);

  expect(() =>
    stripToolModule(
      [
        'import { z } from "zod";',
        'import { defineTool } from "@sweatpan.ts/tools";',
        'export const partial = defineTool("fixture/partial/1").parameters(z.object({}));',
      ].join("\n"),
      "partial.ts",
    ),
  ).toThrow(SweatpantsTransformError);

  expect(() =>
    stripToolModule(
      [
        'import { z } from "zod";',
        'import { defineTool } from "@sweatpan.ts/tools";',
        'export const weird = defineTool("fixture/weird/1").parameters(z.object({})).unknownStep().execute(function* () {});',
      ].join("\n"),
      "weird.ts",
    ),
  ).toThrow(/unsupported defineTool builder method/);
});

it("merges multiple .elicits() calls and supports aliased/namespace defineTool imports", () => {
  const transformed = stripToolModule(
    [
      'import { z } from "zod";',
      'import * as Tools from "@sweatpan.ts/tools";',
      'import { defineEffect } from "@sweatpan.ts/agent";',
      'const first = defineEffect({ key: "a/1", context: z.string(), response: z.string() });',
      'const second = defineEffect({ key: "b/1", context: z.string(), response: z.string() });',
      'export const merged = Tools.defineTool("fixture/merged/1")',
      "  .parameters(z.object({}))",
      "  .elicits({ first })",
      "  .elicits({ second })",
      "  .execute(function* () { return 42; });",
    ].join("\n"),
    "merged.ts",
  );
  expect(transformed).not.toBeNull();
  expect(transformed!.code).toContain('from "@sweatpan.ts/tools/contract"');
  expect(transformed!.code).toContain('from "@sweatpan.ts/core"');
  expect(transformed!.code).not.toContain("@sweatpan.ts/agent");
  expect(transformed!.code).not.toContain('from "@sweatpan.ts/tools"');
  expect(transformed!.code).toContain("...( { first } )".replace(/\s+/g, "").slice(0, 3));
  expect(transformed!.code).toContain("...({ first }), ...({ second })");
});

it("fails closed on exported server-only imports, re-exports, dynamic imports, non-call defineTool references, and parse errors", () => {
  // Exported implementTool in the same file retains a forbidden server import -> fail closed.
  expect(() =>
    stripToolModule(
      [
        'import { z } from "zod";',
        'import { randomInt } from "node:crypto";',
        'import { defineEffect, defineTool, implementTool } from "@sweatpan.ts/agent";',
        'const draw = defineEffect({ key: "x/draw/1", context: z.number(), response: z.number() });',
        'export const game = defineTool("x/game/1")',
        "  .parameters(z.object({}))",
        "  .capabilities({ draw })",
        "  .execute(function* (_input, ctx) { return yield* ctx.call.draw(1); });",
        "export const install = implementTool(game, { draw: (n) => randomInt(n) });",
      ].join("\n"),
      "leaky.ts",
    ),
  ).toThrow(/server-only import/);

  // Re-export from server-only module -> fail closed.
  expect(() =>
    stripToolModule(
      [
        'import { z } from "zod";',
        'import { defineTool } from "@sweatpan.ts/tools";',
        'export { implementTool } from "@sweatpan.ts/tools";',
        'export const tool = defineTool("x/reexport/1").parameters(z.object({})).execute(function* () { return 1; });',
      ].join("\n"),
      "reexport.ts",
    ),
  ).toThrow(/server-only re-export/);

  expect(() =>
    stripToolModule(
      [
        'import { z } from "zod";',
        'import { defineTool } from "@sweatpan.ts/tools";',
        'export * from "node:fs";',
        'export const tool = defineTool("x/reexport-all/1").parameters(z.object({})).execute(function* () { return 1; });',
      ].join("\n"),
      "reexport-all.ts",
    ),
  ).toThrow(/server-only re-export/);

  // Static dynamic import of a server-only module from surviving code -> fail closed.
  expect(() =>
    stripToolModule(
      [
        'import { z } from "zod";',
        'import { defineTool } from "@sweatpan.ts/tools";',
        'export const load = () => import("@sweatpan.ts/providers-pi-ai");',
        'export const tool = defineTool("x/dyn/1").parameters(z.object({})).execute(function* () { return 1; });',
      ].join("\n"),
      "dyn.ts",
    ),
  ).toThrow(/server-only dynamic import/);

  // Non-call alias of defineTool -> fail closed instead of returning null.
  expect(() =>
    stripToolModule(
      [
        'import { z } from "zod";',
        'import { defineTool } from "@sweatpan.ts/tools";',
        "const dt = defineTool;",
        'export const sneaky = dt("x/sneaky/1").parameters(z.object({})).execute(function* () { return 1; });',
      ].join("\n"),
      "alias.ts",
    ),
  ).toThrow(/called directly/);

  // Syntax error in a module referencing defineTool -> fail closed instead of returning null.
  expect(() =>
    stripToolModule(
      'import { defineTool } from "@sweatpan.ts/tools";\nexport const broken = defineTool("x/1").parameters(;',
      "broken.ts",
    ),
  ).toThrow(/failed to parse/);
});

it("prunes mutually recursive dead server helpers, preserves hashbangs/directives, and blocks transitive server imports in Vite client builds", async () => {
  // 1. Mutually recursive dead server helpers + leading directive prologue.
  const cyclicSource = [
    '"use client";',
    'import { z } from "zod";',
    'import { randomInt } from "node:crypto";',
    'import { defineTool } from "@sweatpan.ts/tools";',
    "function even(n: number): number { return n <= 0 ? randomInt(5) : odd(n - 1); }",
    "function odd(n: number): number { return n <= 0 ? 1 : even(n - 1); }",
    'export const cyclicTool = defineTool("x/cyclic/1")',
    "  .parameters(z.object({ n: z.number() }))",
    "  .execute(function* ({ n }) { return even(n); });",
  ].join("\n");
  const stripped = stripToolModule(cyclicSource, "cyclic.ts");
  expect(stripped).not.toBeNull();
  expect(stripped!.code.startsWith('"use client";\n')).toBe(true);
  expect(stripped!.code).not.toContain("node:crypto");
  expect(stripped!.code).not.toContain("function even");
  expect(stripped!.code).not.toContain("function odd");

  // 2. Transitive server-only import via a retained helper fails the client Vite build via resolveId.
  const dir = makeFixtureDir("vite-transitive-leak-");
  writeFileSync(
    join(dir, "db-helper.ts"),
    'import { DatabaseSync } from "node:sqlite";\nexport const label = String(typeof DatabaseSync);\n',
  );
  writeFileSync(
    join(dir, "tool-with-leaky-helper.ts"),
    [
      'import { z } from "zod";',
      'import { defineTool } from "@sweatpan.ts/tools";',
      'import { label } from "./db-helper.ts";',
      'export const leaky = defineTool("x/transitive/1")',
      "  .description(label)",
      "  .parameters(z.object({}))",
      "  .execute(function* () { return 1; });",
    ].join("\n"),
  );
  await expect(
    viteBuild({
      root: acceptanceRoot,
      logLevel: "silent",
      plugins: [sweatpants()],
      resolve: { conditions: ["development"] },
      build: {
        write: false,
        lib: { entry: join(dir, "tool-with-leaky-helper.ts"), formats: ["es"] },
      },
    }),
  ).rejects.toThrow(/Server-only module "node:sqlite" cannot be imported into the client bundle/);

  // 3. `packages` option configures client optimizeDeps.exclude for dev pre-bundling.
  const plugin = sweatpants({ packages: ["@acme/tools"] });
  const configHook = typeof plugin.config === "function" ? plugin.config : plugin.config?.handler;
  const userConfig = await configHook?.call(
    {} as never,
    {},
    { command: "serve", mode: "development" },
  );
  expect(userConfig).toEqual({
    environments: {
      client: {
        optimizeDeps: {
          exclude: ["@acme/tools"],
        },
      },
    },
  });
});

it("supports .samples() and .result() in any builder order", () => {
  const schema = z.object({ ok: z.boolean() });
  const samplesFirst = defineTool("fixture/order/samples-first/1")
    .parameters(z.object({ prompt: z.string() }))
    .samples()
    .result(schema)
    .execute(function* ({ prompt }, ctx) {
      const text = yield* ctx.sample({ prompt });
      return { ok: text.length > 0 };
    });
  const resultFirst = defineTool("fixture/order/result-first/1")
    .parameters(z.object({ prompt: z.string() }))
    .result(schema)
    .samples()
    .execute(function* ({ prompt }, ctx) {
      const text = yield* ctx.sample({ prompt });
      return { ok: text.length > 0 };
    });
  expect(samplesFirst.resultSchema).toBe(schema);
  expect(resultFirst.resultSchema).toBe(schema);
  expect("sample" in samplesFirst.capabilities).toBe(true);
  expect("sample" in resultFirst.capabilities).toBe(true);
});

it("handles lexical shadowing, JSX member roots, runtime TS nodes, and emits accurate single-pass source maps", () => {
  const source = [
    'import { z } from "zod";',
    'import { readFile } from "node:fs/promises";',
    'import { defineTool } from "@sweatpan.ts/tools";',
    'import { Icons } from "./icons.tsx";',
    'import { seed } from "./seed.ts";',
    "",
    "const unusedServerHelper = () => readFile('secret.txt');",
    "export const normalize = (readFile: string) => readFile.trim();",
    "export enum Kind { First = seed }",
    "export const Icon = () => <Icons.Check />;",
    'export const myTool = defineTool("x/shadow/1")',
    "  .parameters(z.object({ name: z.string() }))",
    "  .execute(function* () { unusedServerHelper(); return 1; });",
  ].join("\n");

  const result = stripToolModule(source, "widget.tsx");
  expect(result).not.toBeNull();
  // Shadowed parameter `readFile` did NOT retain the `node:fs/promises` import!
  expect(result!.code).not.toContain("node:fs/promises");
  expect(result!.code).not.toContain("unusedServerHelper");
  // JSX member root `Icons` and enum initializer `seed` ARE retained!
  expect(result!.code).toContain('from "./icons.tsx"');
  expect(result!.code).toContain('from "./seed.ts"');
  // Single MagicString map points back to original source and maps `export const normalize`.
  expect(result!.map.sources).toEqual(["widget.tsx"]);
  expect(result!.map.mappings.length).toBeGreaterThan(0);
});

it("strips published single-file tools inside node_modules in client Vite builds", async () => {
  const dir = makeFixtureDir("vite-strip-pkg-");
  const pkgDir = join(dir, "node_modules", "fake-tool-pkg");
  const entryPath = join(dir, "entry.ts");
  const pkgToolPath = join(pkgDir, "index.ts");

  const { mkdirSync } = await import("node:fs");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    pkgToolPath,
    [
      'import { z } from "zod";',
      'import { randomInt } from "node:crypto";',
      'import { defineTool } from "@sweatpan.ts/tools";',
      'export const publishedTool = defineTool("pkg/tool/1")',
      '  .named("pkg_tool")',
      "  .parameters(z.object({}))",
      "  .execute(function* () { return randomInt(10); });",
    ].join("\n"),
  );
  writeFileSync(
    entryPath,
    'export { publishedTool } from "./node_modules/fake-tool-pkg/index.ts";\n',
  );

  const built = (await viteBuild({
    root: acceptanceRoot,
    logLevel: "silent",
    plugins: [sweatpants()],
    resolve: { conditions: ["development"] },
    build: {
      write: false,
      minify: false,
      lib: { entry: entryPath, formats: ["es"] },
    },
  })) as Rollup.RollupOutput[];

  const emitted = built
    .flatMap((out) =>
      out.output.filter((item): item is Rollup.OutputChunk => item.type === "chunk"),
    )
    .map((chunk) => chunk.code)
    .join("\n");

  expect(emitted).toContain("pkg/tool/1");
  expect(emitted).not.toContain("node:crypto");
  expect(emitted).not.toContain("randomInt");
});

forEachRuntime((runtime) => {
  it(`${runtime.name}: defineTool(...).result(schema) preserves body typing, host execution, and rejects duplicate .result()`, async () => {
    const schema = z.object({ total: z.number() });
    const base = defineTool("fixture/result-schema/1")
      .parameters(z.object({ a: z.number(), b: z.number() }))
      .result(schema);

    expect(() => (base as unknown as { result(s: unknown): unknown }).result(schema)).toThrow(
      /Duplicate tool result schema/,
    );

    const add = base.execute(function* ({ a, b }) {
      return { total: a + b };
    });
    expect(add.resultSchema).toBe(schema);

    const dbDir = mkdtempSync(join(tmpdir(), "vite-result-db-"));
    onTestFinished(() => rmSync(dbDir, { recursive: true, force: true }));
    const dbPath = join(dbDir, "tools.sqlite");
    const host = createToolHost(runtime, {
      name: "result-schema-test",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(dbPath)),
    });
    const step = await runtime.start(() => host.operations.invoke(add, "add-1", { a: 2, b: 3 }))
      .result;
    expect(step).toEqual({ done: true, state: "completed", value: { total: 5 } });
  });
});
