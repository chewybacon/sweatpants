import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isBuiltin } from "node:module";
import ts from "typescript-api";
import { it, expect, onTestFinished } from "vitest";

const workspace = resolve(import.meta.dirname, "../../..");
const concrete =
  /^(?:@sweatpan\.ts\/(?:agent|runtime-effect(?:ion)?|codemode-runtime-lua|tool-build|testing|acceptance)|@types\/node|typescript(?:-api)?|vite|react(?:-dom)?|effection|effect)(?:\/|$)/;
function manifest(directory: string) {
  return JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
}

it("keeps optional assemblies out of the portable installation", () => {
  const seen = new Set<string>();
  function visit(directory: string, path: string[]) {
    const pkg = manifest(directory);
    if (seen.has(pkg.name)) {
      return;
    }
    seen.add(pkg.name);
    for (const id of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
      if (pkg.peerDependenciesMeta?.[id]?.optional && !pkg.dependencies?.[id]) {
        continue;
      }
      const chain = [...path, id];
      expect(id, chain.join(" → ")).not.toMatch(concrete);
      if (pkg.dependencies?.[id]?.startsWith("workspace:")) {
        visit(join(directory, "node_modules", id), chain);
      }
    }
  }
  visit(join(workspace, "codemode"), ["codemode"]);
});

// Inspect actual emitted files as well as source. Tree shaking cannot expose a
// forbidden type alias. Walk each edge with the conditions of its consumer.
function check(entry: string, forbidden: RegExp) {
  const seen = new Set<string>();
  const development = entry.includes("/src/");
  const js = entry.endsWith(".js");
  const cache = ts.createModuleResolutionCache(workspace, (value) => value);
  function visit(filename: string, path: string[]) {
    if (seen.has(filename)) {
      return;
    }
    seen.add(filename);
    const source = readFileSync(filename, "utf8");
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    for (const { fileName: id } of imports) {
      const chain = [...path, id];
      if (forbidden.test(id) || (forbidden === concrete && isBuiltin(id))) {
        throw new Error(chain.join(" → "));
      }
      if (
        !id.startsWith(".") &&
        !id.startsWith("@sweatpan.ts/") &&
        !id.startsWith("@standard-durability/")
      ) {
        continue;
      }
      const resolved = ts.resolveModuleName(
        id,
        filename,
        {
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          customConditions: development ? ["development"] : [],
          allowJs: true,
        },
        ts.sys,
        cache,
      ).resolvedModule;
      if (!resolved) {
        throw new Error("Unresolved: " + chain.join(" → "));
      }
      const target = js
        ? resolved.resolvedFileName.replace(/\.d\.ts$/, ".js")
        : resolved.resolvedFileName;
      visit(target, chain);
    }
  }
  visit(entry, [relative(workspace, entry)]);
}

it("checks dependency direction through source, JS, declaration and barrel edges", () => {
  for (const [folder, suffix] of [
    ["src", ".ts"],
    ["dist", ".d.ts"],
    ["dist", ".js"],
  ] as const) {
    const entry = (owner: string, file: string) => join(workspace, owner, folder, file + suffix);
    for (const path of ["index", "playground", "environment/handler"]) {
      check(entry("codemode", path), concrete);
    }
    check(
      entry("tools", "portable"),
      /^@sweatpan\.ts\/(codemode(?:-runtime-lua)?|tool-build)(\/|$)/,
    );
    for (const owner of ["durable", "hosting"]) {
      check(entry(owner, "index"), /^@sweatpan\.ts\/(tools|agent|codemode)(\/|$)/);
    }
    check(entry("tools", "routing"), concrete);
    check(entry("codemode-runtime-lua", "node"), /^@sweatpan\.ts\/(codemode|tools)(\/|$)/);
    check(entry("tool-build", "index"), /^(vite|@sweatpan\.ts\/codemode(?:-compiler[^/]*)?)(\/|$)/);
    for (const file of [
      "node",
      "environment/advance",
      "environment/types",
      "environment/inspect",
    ]) {
      expect(readFileSync(entry("codemode", file), "utf8")).not.toMatch(
        /EffectionYield|EffectRuntime|configureFramework|tools\/internal|createToolRunner|@sweatpan.ts\/runtime-effect/,
      );
    }
  }
});

it("reports the full import path for an indirect type leak and rejects private paths", () => {
  const dir = mkdtempSync(join(import.meta.dirname, ".imports-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "index.ts");
  writeFileSync(entry, 'export type { Leaked } from "./barrel.ts";');
  writeFileSync(
    join(dir, "barrel.ts"),
    'export type { EffectionYield as Leaked } from "@sweatpan.ts/runtime-effection";',
  );
  expect(() => check(entry, concrete)).toThrow(
    /index.ts → .\/barrel.ts → @sweatpan.ts\/runtime-effection/,
  );
  writeFileSync(join(dir, "barrel.ts"), 'export * from "@sweatpan.ts/tools/src/host";');
  expect(() => check(entry, concrete)).toThrow(
    /Unresolved: .*barrel.ts → @sweatpan.ts\/tools\/src\/host/,
  );
});
