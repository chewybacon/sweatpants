import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve, dirname, relative } from "node:path";
import ts from "typescript-api";

import { contractText, type Shape, type Contracts } from "@sweatpan.ts/tools/portable";

// Follow the same path as ToolResult<T>: call -> Operation -> successful Outcome.
// Do not couple extraction to the type parameter order of ToolDefinition.
function terminalResult(checker: ts.TypeChecker, definition: ts.Type) {
  const call = definition.getProperty("call");
  const operation = call && checker.getTypeOfSymbol(call).getCallSignatures()[0]?.getReturnType();
  if (operation?.symbol?.name !== "Operation") {
    return undefined;
  }
  const params = (operation as ts.TypeReference).target?.typeParameters;
  const resultIndex = params?.findIndex((p) => p.symbol.name === "T") ?? -1;
  if (resultIndex < 0) {
    return undefined;
  }
  const outcome = checker.getTypeArguments(operation as ts.TypeReference)[resultIndex];
  if (!outcome?.isUnion()) {
    return undefined;
  }
  const success = outcome.types.find((branch) => {
    const ok = branch.getProperty("ok");
    return ok && checker.getTypeOfSymbol(ok) === checker.getTrueType();
  });
  const value = success?.getProperty("value");
  return value && checker.getTypeOfSymbol(value);
}

function projectResult(checker: ts.TypeChecker, result: ts.Type): Shape {
  const visiting = new Set<ts.Type>();
  function visit(type: ts.Type, path: string, optional = false): Shape {
    function unsupported(): never {
      throw new Error(path + ": unsupported " + checker.typeToString(type));
    }
    if (visiting.has(type)) {
      throw new Error(path + ": recursive result");
    }
    visiting.add(type);
    try {
      if (type.flags & ts.TypeFlags.Boolean) {
        return { type: "boolean" };
      }
      if (type.isUnion()) {
        const anyOf = type.types
          .filter((t) => !optional || !(t.flags & ts.TypeFlags.Undefined))
          .map((t) => visit(t, path));
        if (!anyOf.length) {
          return unsupported();
        }
        return anyOf.length === 1 ? anyOf[0]! : { anyOf };
      }
      if (type.isStringLiteral() || type.isNumberLiteral()) {
        return { const: type.value };
      }
      if (type.flags & ts.TypeFlags.BooleanLiteral) {
        return { const: checker.typeToString(type) === "true" };
      }
      if (type.flags & ts.TypeFlags.String) {
        return { type: "string" };
      }
      if (type.flags & ts.TypeFlags.Number) {
        return { type: "number" };
      }
      if (type.flags & ts.TypeFlags.Null) {
        return { type: "null" };
      }
      if (checker.isArrayType(type)) {
        const item = type.getNumberIndexType();
        return item ? { type: "array", items: visit(item, path + "[]") } : unsupported();
      }
      if (
        !(type.flags & ts.TypeFlags.Object || type.isIntersection()) ||
        type.isClass() ||
        type.getCallSignatures().length ||
        type.getConstructSignatures().length ||
        checker.getIndexInfosOfType(type).length
      ) {
        return unsupported();
      }
      const entries: [string, Shape][] = [];
      const required: string[] = [];
      for (const prop of checker.getPropertiesOfType(type)) {
        const key = prop.name;
        if (
          key.startsWith("__@") ||
          ["__workflow_json_array", "__workflow_json_null"].includes(key)
        ) {
          throw new Error(path + "." + key + ": nonportable key");
        }
        const isOptional = Boolean(prop.flags & ts.SymbolFlags.Optional);
        if (!isOptional) {
          required.push(key);
        }
        entries.push([key, visit(checker.getTypeOfSymbol(prop), path + "." + key, isOptional)]);
      }
      return {
        type: "object",
        properties: Object.fromEntries(entries),
        required,
        additionalProperties: false,
      };
    } finally {
      visiting.delete(type);
    }
  }
  return visit(result, "result");
}

/** Both builders use the same compiler graph. No imports from the selected project execute. */
export function createToolBuild(project: string | URL = "tsconfig.json") {
  const modules = new Map<
    string,
    { text: string; sites: { start: number; end: number; key: string }[] }
  >();
  const path = typeof project === "string" ? resolve(project) : fileURLToPath(project);
  const base = dirname(path);
  const config = ts.readConfigFile(path, (file) => ts.sys.readFile(file));
  if (config.error) {
    throw new Error("Cannot read tool project: " + path);
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, base, {}, path);
  if (parsed.errors.length) {
    throw new Error(ts.flattenDiagnosticMessageText(parsed.errors[0]!.messageText, "\n"));
  }
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const checker = program.getTypeChecker();
  const digest = createHash("sha256").update(
    JSON.stringify([1, ts.version, parsed.options, config.config]),
  );
  const tools: Contracts["tools"] = Object.create(null);
  for (const file of program.getSourceFiles()) {
    digest.update(JSON.stringify([relative(base, file.fileName), file.text]));
    if (file.isDeclarationFile || !file.text.includes("execute")) {
      continue;
    }
    function scan(node: ts.Node) {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "execute"
      ) {
        let root = node.expression.expression;
        while (ts.isCallExpression(root) && ts.isPropertyAccessExpression(root.expression)) {
          root = root.expression.expression;
        }
        if (ts.isCallExpression(root) && root.arguments[0]) {
          const definition = checker.getTypeAtLocation(node);
          const id = checker.getTypeAtLocation(root.arguments[0]);
          if (definition.symbol?.name === "ToolDefinition" && id.isStringLiteral()) {
            const key = id.value;
            const result = terminalResult(checker, definition);
            const name = resolve(file.fileName);
            const module = modules.get(name) ?? { text: file.text, sites: [] };
            module.sites.push({ start: node.getStart(file), end: node.end, key });
            modules.set(name, module);
            if (Object.hasOwn(tools, key)) {
              tools[key] = { error: "ambiguous definition" };
            } else if (!result) {
              tools[key] = { error: "unrecognized tool result declaration" };
            } else {
              try {
                tools[key] = { result: projectResult(checker, result) };
              } catch (error) {
                tools[key] = {
                  error: error instanceof Error ? error.message : "unsupported result",
                };
              }
            }
          }
        }
      }
      ts.forEachChild(node, scan);
    }
    scan(file);
  }
  const contracts: Contracts = { version: 1, revision: digest.digest("hex"), tools };
  // Bind the expectation into the server code. Replacing the external JSON
  // cannot also change what this exact declaration expects.
  function transform(code: string, filename: string, assetUrl: string) {
    const module = modules.get(resolve(filename));
    if (!module) {
      return;
    }
    if (module.text !== code) {
      throw new Error(filename + ": tool source changed after extraction");
    }
    let output = code;
    for (const site of [...module.sites].reverse()) {
      const expected = {
        version: contracts.version,
        revision: contracts.revision,
        digest: createHash("sha256").update(contractText(site.key, tools[site.key])).digest("hex"),
      };
      output =
        output.slice(0, site.start) +
        "__pairTool(" +
        output.slice(site.start, site.end) +
        ", " +
        JSON.stringify(expected) +
        ", __readContracts)" +
        output.slice(site.end);
    }
    return (
      'import { pairDefinition as __pairTool } from "@sweatpan.ts/tools/portable";\n' +
      'import { readFileSync as __readToolFile } from "node:fs";\n' +
      "function __readContracts(){return JSON.parse(__readToolFile(new URL(" +
      assetUrl +
      '), "utf8"))}\n' +
      output
    );
  }
  return { contracts, transform };
}

export function buildContracts(project?: string | URL): Contracts {
  return createToolBuild(project).contracts;
}

/** Vite server adapter. No Vite dependency or selected-module evaluation. */
export function toolContracts(project?: string | URL) {
  let build: ReturnType<typeof createToolBuild>;
  let url: string;
  return {
    name: "sweatpants:portable-contracts",
    enforce: "pre" as const,
    apply(config: { build?: { ssr?: boolean | string } }, env: { command: string }) {
      return env.command === "build" && !!config.build?.ssr;
    },
    config() {
      return { build: { ssrEmitAssets: true } };
    },
    buildStart(this: {
      emitFile(file: { type: "asset"; fileName: string; source: string }): string;
    }) {
      build = createToolBuild(project);
      const reference = this.emitFile({
        type: "asset",
        fileName: "contracts.json",
        source: JSON.stringify(build.contracts),
      });
      url = "import.meta.ROLLUP_FILE_URL_" + reference;
    },
    transform(code: string, id: string) {
      return build.transform(code, id, url);
    },
  };
}
