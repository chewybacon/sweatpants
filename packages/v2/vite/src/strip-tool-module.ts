import MagicString from "magic-string";
import {
  parseSync,
  visitorKeys,
  type CallExpression,
  type Expression,
  type ImportDeclaration,
  type MemberExpression,
  type Node,
  type Program,
  type Statement,
} from "oxc-parser";
import type { StripToolModuleResult } from "./contracts.ts";

const DEFAULT_TOOL_MODULES = new Set(["@sweatpan.ts/tools", "@sweatpan.ts/agent"]);
const CORE_REWRITABLE_EXPORTS = new Set(["defineEffect", "reject"]);
const CONTRACT_MODULE = "@sweatpan.ts/tools/contract";
const CORE_MODULE = "@sweatpan.ts/core";

export type SweatpantsTransformErrorCode =
  | "incomplete_tool_chain"
  | "unsupported_tool_chain"
  | "side_effect_import";

export class SweatpantsTransformError extends Error {
  readonly code: SweatpantsTransformErrorCode;

  constructor(code: SweatpantsTransformErrorCode, message: string) {
    super(message);
    this.name = "SweatpantsTransformError";
    this.code = code;
  }
}

interface ParsedToolChain {
  /** Outermost `.execute(...)` call expression to replace. */
  readonly outer: CallExpression;
  /** The root `defineTool(id)` call expression. */
  readonly root: CallExpression;
  readonly idExpr: Expression;
  readonly nameExpr?: Expression | undefined;
  readonly descriptionExpr?: Expression | undefined;
  readonly parametersExpr: Expression;
  readonly elicitsExprs: readonly Expression[];
  readonly resultExpr?: Expression | undefined;
}

interface TopLevelDecl {
  readonly statement: Statement;
  readonly bindings: readonly string[];
  readonly exported: boolean;
}

function langFromId(id: string): "ts" | "tsx" | "js" | "jsx" {
  const clean = id.split("?", 1)[0] ?? id;
  if (clean.endsWith(".tsx")) {
    return "tsx";
  }
  if (clean.endsWith(".ts") || clean.endsWith(".mts") || clean.endsWith(".cts")) {
    return "ts";
  }
  if (clean.endsWith(".jsx")) {
    return "jsx";
  }
  return "js";
}

function isAstNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && "type" in value;
}

function childNodes(node: Node): Node[] {
  const keys = visitorKeys[node.type] as readonly string[] | undefined;
  if (!keys) {
    return [];
  }
  const result: Node[] = [];
  for (const key of keys) {
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) {
          result.push(item);
        }
      }
    } else if (isAstNode(value)) {
      result.push(value);
    }
  }
  return result;
}

function collectPatternBindings(pattern: Node | null | undefined, into: string[]): void {
  if (!pattern) {
    return;
  }
  switch (pattern.type) {
    case "Identifier":
      into.push(pattern.name);
      return;
    case "AssignmentPattern":
      collectPatternBindings(pattern.left, into);
      return;
    case "RestElement":
      collectPatternBindings(pattern.argument, into);
      return;
    case "ArrayPattern":
      for (const element of pattern.elements) {
        collectPatternBindings(element, into);
      }
      return;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        if (prop.type === "RestElement") {
          collectPatternBindings(prop.argument, into);
        } else {
          collectPatternBindings(prop.value, into);
        }
      }
      return;
    default:
      return;
  }
}

function unwrapExpression(expr: Expression): Expression {
  let current = expr;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function isDefineToolCall(
  call: CallExpression,
  directNames: ReadonlySet<string>,
  namespaceNames: ReadonlySet<string>,
): boolean {
  const callee = unwrapExpression(call.callee);
  if (callee.type === "Identifier") {
    return directNames.has(callee.name);
  }
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    namespaceNames.has(callee.object.name) &&
    callee.property.type === "Identifier" &&
    callee.property.name === "defineTool"
  ) {
    return true;
  }
  return false;
}

function memberMethodName(member: MemberExpression): string | undefined {
  if (member.computed || member.property.type !== "Identifier") {
    return undefined;
  }
  return member.property.name;
}

function parseToolChain(
  outer: CallExpression,
  directNames: ReadonlySet<string>,
  namespaceNames: ReadonlySet<string>,
  filename: string,
): ParsedToolChain | undefined {
  const steps: { readonly method: string; readonly call: CallExpression }[] = [];
  let cursor: Expression = outer;

  while (cursor.type === "CallExpression") {
    if (isDefineToolCall(cursor, directNames, namespaceNames)) {
      if (steps.length === 0) {
        throw new SweatpantsTransformError(
          "incomplete_tool_chain",
          `${filename}: defineTool(...) in a client-imported module must form a static chain ending in .execute(...)`,
        );
      }
      if (cursor.arguments.length !== 1 || cursor.arguments[0].type === "SpreadElement") {
        throw new SweatpantsTransformError(
          "unsupported_tool_chain",
          `${filename}: defineTool(...) must receive a single static id expression`,
        );
      }
      const idExpr: Expression = cursor.arguments[0];
      let nameExpr: Expression | undefined;
      let descriptionExpr: Expression | undefined;
      let parametersExpr: Expression | undefined;
      let resultExpr: Expression | undefined;
      const elicitsExprs: Expression[] = [];

      // Steps were collected outside-in; process root-to-terminal.
      if (steps[0].method !== "execute") {
        throw new SweatpantsTransformError(
          "incomplete_tool_chain",
          `${filename}: defineTool(...) in a client-imported module must end with .execute(...)`,
        );
      }

      for (let i = steps.length - 1; i >= 0; i -= 1) {
        const { method, call } = steps[i];
        const arg = call.arguments[0] as
          | Expression
          | { readonly type: "SpreadElement" }
          | undefined;
        switch (method) {
          case "named":
            if (call.arguments.length !== 1 || !arg || arg.type === "SpreadElement") {
              throw new SweatpantsTransformError(
                "unsupported_tool_chain",
                `${filename}: .named(...) must receive a single expression`,
              );
            }
            nameExpr = arg;
            break;
          case "description":
            if (call.arguments.length !== 1 || !arg || arg.type === "SpreadElement") {
              throw new SweatpantsTransformError(
                "unsupported_tool_chain",
                `${filename}: .description(...) must receive a single expression`,
              );
            }
            descriptionExpr = arg;
            break;
          case "parameters":
            if (call.arguments.length !== 1 || !arg || arg.type === "SpreadElement") {
              throw new SweatpantsTransformError(
                "unsupported_tool_chain",
                `${filename}: .parameters(...) must receive a single schema expression`,
              );
            }
            parametersExpr = arg;
            break;
          case "elicits":
            if (call.arguments.length !== 1 || !arg || arg.type === "SpreadElement") {
              throw new SweatpantsTransformError(
                "unsupported_tool_chain",
                `${filename}: .elicits(...) must receive a single object expression`,
              );
            }
            elicitsExprs.push(arg);
            break;
          case "result":
            if (call.arguments.length !== 1 || !arg || arg.type === "SpreadElement") {
              throw new SweatpantsTransformError(
                "unsupported_tool_chain",
                `${filename}: .result(...) must receive a single schema expression`,
              );
            }
            resultExpr = arg;
            break;
          case "capabilities":
          case "samples":
          case "execute":
            break;
          default:
            throw new SweatpantsTransformError(
              "unsupported_tool_chain",
              `${filename}: unsupported defineTool builder method .${method}(...) in client-imported module`,
            );
        }
      }

      if (!parametersExpr) {
        throw new SweatpantsTransformError(
          "unsupported_tool_chain",
          `${filename}: defineTool(...) chain is missing .parameters(...)`,
        );
      }

      return {
        outer,
        root: cursor,
        idExpr,
        nameExpr,
        descriptionExpr,
        parametersExpr,
        elicitsExprs,
        resultExpr,
      };
    }

    const callee = unwrapExpression(cursor.callee);
    if (callee.type !== "MemberExpression") {
      return undefined;
    }
    const method = memberMethodName(callee);
    if (!method) {
      return undefined;
    }
    steps.push({ method, call: cursor });
    cursor = unwrapExpression(callee.object);
  }

  return undefined;
}

function findToolChains(
  program: Program,
  directNames: ReadonlySet<string>,
  namespaceNames: ReadonlySet<string>,
  filename: string,
): ParsedToolChain[] {
  const chains: ParsedToolChain[] = [];
  const visitedRoots = new Set<number>();

  // Walk outer-first so an enclosing `.execute(...)` claims the entire chain before
  // its inner intermediate builder calls are visited.
  function walk(node: Node): void {
    if (node.type === "CallExpression") {
      const chain = parseToolChain(node, directNames, namespaceNames, filename);
      if (chain) {
        visitedRoots.add(chain.root.start);
        chains.push(chain);
        // Do not descend into stripped `.capabilities(...)` or `.execute(...)`,
        // but DO inspect kept expressions in case of nested tool definitions.
        walk(chain.idExpr);
        if (chain.nameExpr) {
          walk(chain.nameExpr);
        }
        if (chain.descriptionExpr) {
          walk(chain.descriptionExpr);
        }
        walk(chain.parametersExpr);
        for (const expr of chain.elicitsExprs) {
          walk(expr);
        }
        if (chain.resultExpr) {
          walk(chain.resultExpr);
        }
        return;
      }
      if (isDefineToolCall(node, directNames, namespaceNames) && !visitedRoots.has(node.start)) {
        throw new SweatpantsTransformError(
          "incomplete_tool_chain",
          `${filename}: defineTool(...) in a client-imported module must end with .execute(...)`,
        );
      }
    }
    for (const child of childNodes(node)) {
      walk(child);
    }
  }

  for (const statement of program.body) {
    walk(statement);
  }

  return chains;
}

function collectReferencedIdentifiers(root: Node): Set<string> {
  const refs = new Set<string>();

  function visit(node: Node, parent: Node | undefined, parentKey: string | undefined): void {
    // Skip TypeScript type-only subtrees completely: esbuild/oxc strips them at compile time.
    if (
      node.type.startsWith("TS") &&
      node.type !== "TSAsExpression" &&
      node.type !== "TSSatisfiesExpression" &&
      node.type !== "TSNonNullExpression" &&
      node.type !== "TSTypeAssertion"
    ) {
      return;
    }

    if (node.type === "Identifier") {
      if (isValueReference(parent, parentKey)) {
        refs.add(node.name);
      }
      return;
    }

    if (node.type === "JSXIdentifier") {
      if (
        (parent?.type === "JSXOpeningElement" || parent?.type === "JSXClosingElement") &&
        parentKey === "name" &&
        /^[A-Z]/.test(node.name)
      ) {
        refs.add(node.name);
      }
      return;
    }

    const keys = visitorKeys[node.type] as readonly string[] | undefined;
    if (!keys) {
      return;
    }
    for (const key of keys) {
      if (
        key === "typeAnnotation" ||
        key === "returnType" ||
        key === "typeParameters" ||
        key === "typeArguments" ||
        key === "superTypeArguments" ||
        key === "implements"
      ) {
        continue;
      }
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) {
            visit(item, node, key);
          }
        }
      } else if (isAstNode(value)) {
        visit(value, node, key);
      }
    }
  }

  visit(root, undefined, undefined);
  return refs;
}

function isValueReference(parent: Node | undefined, parentKey: string | undefined): boolean {
  if (!parent) {
    return true;
  }
  switch (parent.type) {
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
    case "MetaProperty":
      return false;
    case "ExportSpecifier":
      // `export { local as exported }` references `local`, not `exported`.
      return parentKey === "local";
    case "VariableDeclarator":
      return parentKey !== "id";
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
      return parentKey !== "id" && parentKey !== "params";
    case "ArrowFunctionExpression":
      return parentKey !== "params";
    case "CatchClause":
      return parentKey !== "param";
    case "MemberExpression":
      return parentKey === "object" || (parentKey === "property" && parent.computed);
    case "Property":
      if (parent.shorthand) {
        // `{ a }` in an ObjectExpression references `a`; `{ a }` in an ObjectPattern binds `a`.
        return parentKey === "value";
      }
      return parentKey === "value" || (parentKey === "key" && parent.computed);
    case "MethodDefinition":
    case "PropertyDefinition":
      return parentKey === "value" || (parentKey === "key" && parent.computed);
    case "AssignmentPattern":
      return parentKey === "right";
    case "ArrayPattern":
    case "ObjectPattern":
    case "RestElement":
      return false;
    default:
      return true;
  }
}

function collectTopLevelDeclarations(program: Program): TopLevelDecl[] {
  const decls: TopLevelDecl[] = [];
  for (const statement of program.body) {
    if (statement.type === "VariableDeclaration") {
      const bindings: string[] = [];
      for (const declarator of statement.declarations) {
        collectPatternBindings(declarator.id, bindings);
      }
      decls.push({ statement, bindings, exported: false });
    } else if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") {
      decls.push({
        statement,
        bindings: statement.id ? [statement.id.name] : [],
        exported: false,
      });
    } else if (statement.type === "ExportNamedDeclaration" && statement.declaration) {
      const inner = statement.declaration;
      const bindings: string[] = [];
      if (inner.type === "VariableDeclaration") {
        for (const declarator of inner.declarations) {
          collectPatternBindings(declarator.id, bindings);
        }
      } else if (
        (inner.type === "FunctionDeclaration" || inner.type === "ClassDeclaration") &&
        inner.id
      ) {
        bindings.push(inner.id.name);
      }
      decls.push({ statement, bindings, exported: true });
    }
  }
  return decls;
}

function collectModuleNames(program: Program): Set<string> {
  const names = new Set<string>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const spec of statement.specifiers) {
        names.add(spec.local.name);
      }
    }
  }
  for (const decl of collectTopLevelDeclarations(program)) {
    for (const name of decl.bindings) {
      names.add(name);
    }
  }
  return names;
}

function chooseFreshIdentifier(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) {
    return base;
  }
  let index = 1;
  while (taken.has(`${base}_${index}`)) {
    index += 1;
  }
  return `${base}_${index}`;
}

function formatContractCall(chain: ParsedToolChain, code: string, contractHelper: string): string {
  const fields: string[] = [`id: ${code.slice(chain.idExpr.start, chain.idExpr.end)}`];
  if (chain.nameExpr) {
    fields.push(`name: ${code.slice(chain.nameExpr.start, chain.nameExpr.end)}`);
  }
  if (chain.descriptionExpr) {
    fields.push(
      `description: ${code.slice(chain.descriptionExpr.start, chain.descriptionExpr.end)}`,
    );
  }
  fields.push(`parameters: ${code.slice(chain.parametersExpr.start, chain.parametersExpr.end)}`);
  if (chain.elicitsExprs.length === 1) {
    const only = chain.elicitsExprs[0];
    fields.push(`elicits: ${code.slice(only.start, only.end)}`);
  } else if (chain.elicitsExprs.length > 1) {
    const merged = chain.elicitsExprs
      .map((expr) => `...(${code.slice(expr.start, expr.end)})`)
      .join(", ");
    fields.push(`elicits: { ${merged} }`);
  }
  if (chain.resultExpr) {
    fields.push(`result: ${code.slice(chain.resultExpr.start, chain.resultExpr.end)}`);
  }
  return `${contractHelper}({ ${fields.join(", ")} })`;
}

function formatImportSpecifier(imported: string, local: string, isType: boolean): string {
  const prefix = isType ? "type " : "";
  return imported === local ? `${prefix}${imported}` : `${prefix}${imported} as ${local}`;
}

function importedSpecifierName(
  specifier: Extract<ImportDeclaration["specifiers"][number], { type: "ImportSpecifier" }>,
): string {
  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : specifier.imported.value;
}

/**
 * Strip server-only tool execution bodies, capabilities, sampling opt-ins, and
 * unreachable local helpers/imports from a single-file `defineTool(...)` module
 * for browser builds.
 *
 * Returns `null` when the module does not import `defineTool` from a configured
 * tool package. Throws `SweatpantsTransformError` on side-effect imports or
 * non-static `defineTool` chains in client-imported tool modules.
 */
export function stripToolModule(
  code: string,
  filename = "<tool-module.ts>",
  options?: { readonly toolModules?: readonly string[] },
): StripToolModuleResult | null {
  if (!code.includes("defineTool")) {
    return null;
  }

  const lang = langFromId(filename);
  const parsed = parseSync(filename, code, { lang, sourceType: "module" });
  if (parsed.errors.length > 0) {
    return null;
  }

  const toolModules = new Set(DEFAULT_TOOL_MODULES);
  for (const mod of options?.toolModules ?? []) {
    toolModules.add(mod);
  }

  const directDefineToolNames = new Set<string>();
  const namespaceToolNames = new Set<string>();

  for (const statement of parsed.program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") {
      continue;
    }
    if (!toolModules.has(statement.source.value)) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
        if (importedSpecifierName(specifier) === "defineTool") {
          directDefineToolNames.add(specifier.local.name);
        }
      } else if (specifier.type === "ImportNamespaceSpecifier") {
        namespaceToolNames.add(specifier.local.name);
      }
    }
  }

  if (directDefineToolNames.size === 0 && namespaceToolNames.size === 0) {
    return null;
  }

  const chains = findToolChains(
    parsed.program,
    directDefineToolNames,
    namespaceToolNames,
    filename,
  );
  if (chains.length === 0) {
    return null;
  }

  // Reject bare side-effect imports in stripped tool modules so server setup modules
  // cannot silently execute when the browser imports a tool.
  for (const statement of parsed.program.body) {
    if (
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      statement.specifiers.length === 0
    ) {
      throw new SweatpantsTransformError(
        "side_effect_import",
        `${filename}: side-effect import "${statement.source.value}" is not allowed in a client-imported tool module`,
      );
    }
  }

  const takenNames = collectModuleNames(parsed.program);
  const contractHelper = chooseFreshIdentifier("__sweatpants_contract", takenNames);

  const magic = new MagicString(code);
  for (const chain of chains) {
    magic.overwrite(
      chain.outer.start,
      chain.outer.end,
      formatContractCall(chain, code, contractHelper),
    );
  }

  // Iteratively prune unexported top-level declarations made unreachable after
  // stripping `.capabilities(...)`, `.samples()`, and `.execute(...)`, plus any
  // value imports with zero remaining references.
  let currentCode = magic.toString();

  while (true) {
    const reparsed = parseSync(filename, currentCode, { lang, sourceType: "module" });
    if (reparsed.errors.length > 0) {
      break;
    }
    const decls = collectTopLevelDeclarations(reparsed.program);

    // Count how many statements reference each identifier.
    const refCounts = new Map<string, number>();
    for (const statement of reparsed.program.body) {
      if (statement.type === "ImportDeclaration") {
        continue;
      }
      for (const name of collectReferencedIdentifiers(statement)) {
        refCounts.set(name, (refCounts.get(name) ?? 0) + 1);
      }
    }

    // Remove unexported top-level declarations whose bindings are never referenced
    // outside themselves.
    let changed = false;
    const pruned = new MagicString(currentCode);
    for (const decl of decls) {
      if (decl.exported || decl.bindings.length === 0) {
        continue;
      }
      const selfRefs = collectReferencedIdentifiers(decl.statement);
      const referencedElsewhere = decl.bindings.some((binding) => {
        const total = refCounts.get(binding) ?? 0;
        const own = selfRefs.has(binding) ? 1 : 0;
        return total - own > 0;
      });
      if (!referencedElsewhere) {
        pruned.remove(decl.statement.start, decl.statement.end);
        changed = true;
      }
    }

    if (changed) {
      currentCode = pruned.toString();
      continue;
    }

    // Final import pruning & browser-safe rewriting (`defineEffect`/`reject` moved to `@sweatpan.ts/core`).
    const finalMagic = new MagicString(currentCode);
    const coreImports: string[] = [];

    for (const statement of reparsed.program.body) {
      if (statement.type !== "ImportDeclaration" || statement.importKind === "type") {
        continue;
      }
      const isToolModule = toolModules.has(statement.source.value);
      const keptSpecifiers: string[] = [];
      let defaultLocal: string | undefined;
      let namespaceLocal: string | undefined;
      let movedToCore = false;

      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportDefaultSpecifier") {
          if ((refCounts.get(specifier.local.name) ?? 0) > 0) {
            defaultLocal = specifier.local.name;
          }
        } else if (specifier.type === "ImportNamespaceSpecifier") {
          if ((refCounts.get(specifier.local.name) ?? 0) > 0) {
            namespaceLocal = specifier.local.name;
          }
        } else {
          if (specifier.importKind === "type") {
            keptSpecifiers.push(
              formatImportSpecifier(importedSpecifierName(specifier), specifier.local.name, true),
            );
            continue;
          }
          if ((refCounts.get(specifier.local.name) ?? 0) === 0) {
            continue;
          }
          const imported = importedSpecifierName(specifier);
          if (isToolModule && CORE_REWRITABLE_EXPORTS.has(imported)) {
            coreImports.push(formatImportSpecifier(imported, specifier.local.name, false));
            movedToCore = true;
          } else {
            keptSpecifiers.push(formatImportSpecifier(imported, specifier.local.name, false));
          }
        }
      }

      const originalCount = statement.specifiers.length;
      const keptCount = keptSpecifiers.length + (defaultLocal ? 1 : 0) + (namespaceLocal ? 1 : 0);

      if (keptCount === 0) {
        finalMagic.remove(statement.start, statement.end);
      } else if (keptCount !== originalCount || movedToCore) {
        const parts: string[] = [];
        if (defaultLocal) {
          parts.push(defaultLocal);
        }
        if (namespaceLocal) {
          parts.push(`* as ${namespaceLocal}`);
        }
        if (keptSpecifiers.length > 0) {
          parts.push(`{ ${keptSpecifiers.join(", ")} }`);
        }
        finalMagic.overwrite(
          statement.start,
          statement.end,
          `import ${parts.join(", ")} from ${JSON.stringify(statement.source.value)};`,
        );
      }
    }

    const injected: string[] = [
      `import { defineToolContract as ${contractHelper} } from ${JSON.stringify(CONTRACT_MODULE)};`,
    ];
    if (coreImports.length > 0) {
      injected.push(`import { ${coreImports.join(", ")} } from ${JSON.stringify(CORE_MODULE)};`);
    }
    finalMagic.prepend(`${injected.join("\n")}\n`);

    return {
      code: finalMagic.toString(),
      map: finalMagic.generateMap({ hires: true, source: filename }),
    };
  }

  return null;
}
