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

/** Server-only modules that must never remain as runtime imports after stripping a client tool module. */
const FORBIDDEN_CLIENT_MODULE_PREFIXES = [
  "node:",
  "@sweatpan.ts/storage-sqlite",
  "@sweatpan.ts/execution-worker",
  "@sweatpan.ts/providers-pi-ai",
  "@sweatpan.ts/protocol-mcp",
];

const RUNTIME_TS_NODE_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSEnumDeclaration",
  "TSEnumBody",
  "TSEnumMember",
  "TSModuleDeclaration",
  "TSModuleBlock",
  "TSParameterProperty",
  "TSInstantiationExpression",
]);

export type SweatpantsTransformErrorCode =
  | "incomplete_tool_chain"
  | "unsupported_tool_chain"
  | "unsupported_define_tool_reference"
  | "side_effect_import"
  | "forbidden_client_import"
  | "parse_error";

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

function isRuntimeAstNode(node: Node): boolean {
  return !node.type.startsWith("TS") || RUNTIME_TS_NODE_TYPES.has(node.type);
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
    case "TSParameterProperty":
      collectPatternBindings(pattern.parameter, into);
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
    current.type === "TSNonNullExpression" ||
    current.type === "TSTypeAssertion"
  ) {
    current = current.expression;
  }
  return current;
}

function isDefineToolCall(
  call: CallExpression,
  directNames: ReadonlySet<string>,
  namespaceNames: ReadonlySet<string>,
  shadowed: ReadonlySet<string>,
): boolean {
  const callee = unwrapExpression(call.callee);
  if (callee.type === "Identifier") {
    return directNames.has(callee.name) && !shadowed.has(callee.name);
  }
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    namespaceNames.has(callee.object.name) &&
    !shadowed.has(callee.object.name) &&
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
  shadowed: ReadonlySet<string>,
  filename: string,
): ParsedToolChain | undefined {
  const steps: { readonly method: string; readonly call: CallExpression }[] = [];
  let cursor: Expression = outer;

  while (cursor.type === "CallExpression") {
    if (isDefineToolCall(cursor, directNames, namespaceNames, shadowed)) {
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

/** Collect lexical bindings introduced directly by a scope-creating node. */
function directScopeBindings(node: Node): string[] {
  const names: string[] = [];
  switch (node.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      if (node.type !== "ArrowFunctionExpression" && node.id) {
        names.push(node.id.name);
      }
      for (const param of node.params) {
        collectPatternBindings(param, names);
      }
      return names;
    case "ClassDeclaration":
    case "ClassExpression":
      if (node.id) {
        names.push(node.id.name);
      }
      return names;
    case "CatchClause":
      collectPatternBindings(node.param, names);
      return names;
    case "BlockStatement":
      for (const stmt of node.body) {
        if (stmt.type === "VariableDeclaration") {
          for (const decl of stmt.declarations) {
            collectPatternBindings(decl.id, names);
          }
        } else if (
          (stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") &&
          stmt.id
        ) {
          names.push(stmt.id.name);
        }
      }
      return names;
    case "ForStatement":
      if (node.init?.type === "VariableDeclaration") {
        for (const decl of node.init.declarations) {
          collectPatternBindings(decl.id, names);
        }
      }
      return names;
    case "ForInStatement":
    case "ForOfStatement":
      if (node.left.type === "VariableDeclaration") {
        for (const decl of node.left.declarations) {
          collectPatternBindings(decl.id, names);
        }
      }
      return names;
    default:
      return names;
  }
}

function extendShadowed(
  shadowed: ReadonlySet<string>,
  added: readonly string[],
): ReadonlySet<string> {
  if (added.length === 0) {
    return shadowed;
  }
  const next = new Set(shadowed);
  for (const name of added) {
    next.add(name);
  }
  return next;
}

function keptExpressionsOf(chain: ParsedToolChain): Expression[] {
  const kept: Expression[] = [chain.idExpr];
  if (chain.nameExpr) {
    kept.push(chain.nameExpr);
  }
  if (chain.descriptionExpr) {
    kept.push(chain.descriptionExpr);
  }
  kept.push(chain.parametersExpr);
  kept.push(...chain.elicitsExprs);
  if (chain.resultExpr) {
    kept.push(chain.resultExpr);
  }
  return kept;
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
  // its inner intermediate builder calls are visited. Track lexical shadowing so
  // local variables/params named `defineTool` do not trigger false failures.
  function walk(
    node: Node,
    parent: Node | undefined,
    parentKey: string | undefined,
    shadowed: ReadonlySet<string>,
  ): void {
    if (!isRuntimeAstNode(node)) {
      return;
    }

    if (node.type === "CallExpression") {
      const chain = parseToolChain(node, directNames, namespaceNames, shadowed, filename);
      if (chain) {
        visitedRoots.add(chain.root.start);
        chains.push(chain);
        for (const expr of keptExpressionsOf(chain)) {
          walk(expr, chain.outer, "arguments", shadowed);
        }
        return;
      }
      if (
        isDefineToolCall(node, directNames, namespaceNames, shadowed) &&
        !visitedRoots.has(node.start)
      ) {
        throw new SweatpantsTransformError(
          "incomplete_tool_chain",
          `${filename}: defineTool(...) in a client-imported module must end with .execute(...)`,
        );
      }
    }

    // Reject non-call runtime references to `defineTool` (e.g. `const dt = defineTool`,
    // passing `defineTool` to a helper, or re-exporting it), which would bypass stripping.
    if (
      node.type === "Identifier" &&
      directNames.has(node.name) &&
      !shadowed.has(node.name) &&
      isValueReference(parent, parentKey)
    ) {
      throw new SweatpantsTransformError(
        "unsupported_define_tool_reference",
        `${filename}: "${node.name}" must be called directly in a static defineTool(...).execute(...) chain in client-imported modules`,
      );
    }

    if (
      node.type === "MemberExpression" &&
      !node.computed &&
      node.object.type === "Identifier" &&
      namespaceNames.has(node.object.name) &&
      !shadowed.has(node.object.name) &&
      node.property.type === "Identifier" &&
      node.property.name === "defineTool"
    ) {
      throw new SweatpantsTransformError(
        "unsupported_define_tool_reference",
        `${filename}: "${node.object.name}.defineTool" must be called directly in a static chain in client-imported modules`,
      );
    }

    const nextShadowed = extendShadowed(shadowed, directScopeBindings(node));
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
            walk(item, node, key, nextShadowed);
          }
        }
      } else if (isAstNode(value)) {
        walk(value, node, key, nextShadowed);
      }
    }
  }

  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      continue;
    }
    walk(statement, program, "body", new Set());
  }

  return chains;
}

/**
 * Collect free (non-shadowed) runtime identifier references in `root`, skipping
 * stripped subtrees (`chainsByOuter`) and substituting their kept expressions.
 */
function collectFreeReferences(
  root: Node,
  chainsByOuter: ReadonlyMap<CallExpression, ParsedToolChain>,
): Set<string> {
  const refs = new Set<string>();

  function visit(
    node: Node,
    parent: Node | undefined,
    parentKey: string | undefined,
    shadowed: ReadonlySet<string>,
  ): void {
    if (!isRuntimeAstNode(node)) {
      return;
    }

    if (node.type === "CallExpression") {
      const chain = chainsByOuter.get(node);
      if (chain) {
        for (const expr of keptExpressionsOf(chain)) {
          visit(expr, node, "arguments", shadowed);
        }
        return;
      }
    }

    if (node.type === "Identifier") {
      if (isValueReference(parent, parentKey) && !shadowed.has(node.name)) {
        refs.add(node.name);
      }
      return;
    }

    if (node.type === "JSXIdentifier") {
      const isRootTag =
        (parent?.type === "JSXOpeningElement" || parent?.type === "JSXClosingElement") &&
        parentKey === "name" &&
        /^[A-Z]/.test(node.name);
      const isMemberRoot = parent?.type === "JSXMemberExpression" && parentKey === "object";
      if ((isRootTag || isMemberRoot) && !shadowed.has(node.name)) {
        refs.add(node.name);
      }
      return;
    }

    const nextShadowed = extendShadowed(shadowed, directScopeBindings(node));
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
            visit(item, node, key, nextShadowed);
          }
        }
      } else if (isAstNode(value)) {
        visit(value, node, key, nextShadowed);
      }
    }
  }

  visit(root, undefined, undefined, new Set());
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
    case "TSEnumDeclaration":
    case "TSEnumMember":
    case "TSModuleDeclaration":
      return parentKey !== "id";
    case "TSParameterProperty":
      return parentKey !== "parameter";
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
    } else if (
      statement.type === "FunctionDeclaration" ||
      statement.type === "ClassDeclaration" ||
      statement.type === "TSEnumDeclaration"
    ) {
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
        (inner.type === "FunctionDeclaration" ||
          inner.type === "ClassDeclaration" ||
          inner.type === "TSEnumDeclaration") &&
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

function isForbiddenClientSpecifier(source: string, toolModules: ReadonlySet<string>): boolean {
  if (toolModules.has(source)) {
    return true;
  }
  return FORBIDDEN_CLIENT_MODULE_PREFIXES.some(
    (prefix) => source === prefix || source.startsWith(prefix),
  );
}

/**
 * Strip server-only tool execution bodies, capabilities, sampling opt-ins, and
 * unreachable local helpers/imports from a single-file `defineTool(...)` module
 * for browser builds in a single AST pass on one MagicString (preserving accurate
 * source maps).
 *
 * Returns `null` when the module does not import `defineTool` from a configured
 * tool package. Throws `SweatpantsTransformError` (failing closed) on parse errors
 * in tool modules, non-static `defineTool` usage, bare side-effect imports, or any
 * remaining server-only runtime import (`node:*`, `@sweatpan.ts/tools`, `@sweatpan.ts/agent`,
 * etc.).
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
    throw new SweatpantsTransformError(
      "parse_error",
      `${filename}: failed to parse module referencing defineTool: ${parsed.errors[0].message}`,
    );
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
    if (directDefineToolNames.size > 0) {
      throw new SweatpantsTransformError(
        "incomplete_tool_chain",
        `${filename}: imports defineTool without any static defineTool(...).execute(...) declaration`,
      );
    }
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

  const chainsByOuter = new Map(chains.map((chain) => [chain.outer, chain]));

  // Compute top-level statement dependencies once on the original AST (treating
  // stripped chains as referencing only their kept expressions).
  const decls = collectTopLevelDeclarations(parsed.program);
  const stmtRefs = new Map<Statement, Set<string>>();

  for (const statement of parsed.program.body) {
    if (statement.type === "ImportDeclaration") {
      continue;
    }
    stmtRefs.set(statement, collectFreeReferences(statement, chainsByOuter));
  }

  // Fixed-point pruning on the dependency graph (no reparsing, single MagicString!).
  const removedStmts = new Set<Statement>();
  let changed = true;
  while (changed) {
    changed = false;
    const refCounts = new Map<string, number>();
    for (const [statement, refs] of stmtRefs) {
      if (removedStmts.has(statement)) {
        continue;
      }
      for (const name of refs) {
        refCounts.set(name, (refCounts.get(name) ?? 0) + 1);
      }
    }

    for (const decl of decls) {
      if (decl.exported || decl.bindings.length === 0 || removedStmts.has(decl.statement)) {
        continue;
      }
      const ownRefs = stmtRefs.get(decl.statement);
      const referencedElsewhere = decl.bindings.some((binding) => {
        const total = refCounts.get(binding) ?? 0;
        const own = ownRefs?.has(binding) ? 1 : 0;
        return total - own > 0;
      });
      if (!referencedElsewhere) {
        removedStmts.add(decl.statement);
        changed = true;
      }
    }
  }

  // Final set of free references across all surviving non-import statements.
  const survivingRefs = new Set<string>();
  for (const [statement, refs] of stmtRefs) {
    if (removedStmts.has(statement)) {
      continue;
    }
    for (const name of refs) {
      survivingRefs.add(name);
    }
  }

  // Single MagicString over the original source so every line/column mapping stays exact.
  const takenNames = collectModuleNames(parsed.program);
  const contractHelper = chooseFreshIdentifier("__sweatpants_contract", takenNames);
  const magic = new MagicString(code);

  // 1. Remove pruned unexported statements (and skip rewriting chains inside them).
  for (const stmt of removedStmts) {
    magic.remove(stmt.start, stmt.end);
  }

  // 2. Rewrite surviving `defineTool(...)...execute(...)` chains in place.
  const removedRanges = [...removedStmts].map((stmt) => ({ start: stmt.start, end: stmt.end }));
  for (const chain of chains) {
    const insideRemoved = removedRanges.some(
      (range) => chain.outer.start >= range.start && chain.outer.end <= range.end,
    );
    if (!insideRemoved) {
      magic.overwrite(
        chain.outer.start,
        chain.outer.end,
        formatContractCall(chain, code, contractHelper),
      );
    }
  }

  // 3. Prune unused imports, move `defineEffect`/`reject` to `@sweatpan.ts/core`,
  //    and enforce fail-closed post-conditions against surviving server-only imports.
  const coreImports: string[] = [];
  for (const statement of parsed.program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") {
      continue;
    }
    const source = statement.source.value;
    const isToolModule = toolModules.has(source);
    const keptSpecifiers: string[] = [];
    let keptRuntimeCount = 0;
    let defaultLocal: string | undefined;
    let namespaceLocal: string | undefined;
    let movedToCore = false;

    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportDefaultSpecifier") {
        if (survivingRefs.has(specifier.local.name)) {
          defaultLocal = specifier.local.name;
          keptRuntimeCount += 1;
        }
      } else if (specifier.type === "ImportNamespaceSpecifier") {
        if (survivingRefs.has(specifier.local.name)) {
          namespaceLocal = specifier.local.name;
          keptRuntimeCount += 1;
        }
      } else {
        if (specifier.importKind === "type") {
          keptSpecifiers.push(
            formatImportSpecifier(importedSpecifierName(specifier), specifier.local.name, true),
          );
          continue;
        }
        if (!survivingRefs.has(specifier.local.name)) {
          continue;
        }
        const imported = importedSpecifierName(specifier);
        if (isToolModule && CORE_REWRITABLE_EXPORTS.has(imported)) {
          coreImports.push(formatImportSpecifier(imported, specifier.local.name, false));
          movedToCore = true;
        } else {
          keptSpecifiers.push(formatImportSpecifier(imported, specifier.local.name, false));
          keptRuntimeCount += 1;
        }
      }
    }

    if (keptRuntimeCount > 0 && isForbiddenClientSpecifier(source, toolModules)) {
      throw new SweatpantsTransformError(
        "forbidden_client_import",
        `${filename}: server-only import "${source}" is still referenced by exported code after stripping defineTool; move server implementations (e.g. implementTool, Node APIs) to a server-only module`,
      );
    }

    const originalCount = statement.specifiers.length;
    const keptCount = keptSpecifiers.length + (defaultLocal ? 1 : 0) + (namespaceLocal ? 1 : 0);

    if (keptCount === 0) {
      magic.remove(statement.start, statement.end);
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
      magic.overwrite(
        statement.start,
        statement.end,
        `import ${parts.join(", ")} from ${JSON.stringify(source)};`,
      );
    }
  }

  const injected: string[] = [
    `import { defineToolContract as ${contractHelper} } from ${JSON.stringify(CONTRACT_MODULE)};`,
  ];
  if (coreImports.length > 0) {
    injected.push(`import { ${coreImports.join(", ")} } from ${JSON.stringify(CORE_MODULE)};`);
  }
  magic.prepend(`${injected.join("\n")}\n`);

  return {
    code: magic.toString(),
    map: magic.generateMap({ hires: true, source: filename }),
  };
}
