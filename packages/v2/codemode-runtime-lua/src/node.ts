import { createHash } from "node:crypto";
import type { Runtime } from "@sweatpan.ts/runtime";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import { portable } from "@sweatpan.ts/core/portable";
import {
  callFailure,
  limit,
  refusal,
  type Diagnostic,
  type ProgramLanguage,
  type ProgramResult,
} from "@sweatpan.ts/codemode-runtime/program";
import { createLuaKernel } from "./kernel.ts";
import { createLuaValidator } from "./validation.ts";
import { LuaFailure } from "./evaluator.ts";
import { createRequire } from "node:module";

const wireBytes = 4 * 1024 * 1024;
const envelope = z.strictObject({
  site: z.literal("call"),
  request: z.strictObject({ effect: z.string(), input: z.json() }),
});

const keywords =
  "and break do else elseif end false for function goto if in local nil not or repeat return then true until while";
const globals =
  "workflow string table assert type error pcall input discover describe _ENV _G protected raise enter_cleanup leave_cleanup";
const reserved = new Set((keywords + " " + globals).split(" "));
const builtins = ["discover", "describe"];
const operations =
  "assert type pcall error string.sub string.char table.concat workflow.scope workflow.null workflow.array workflow.is_null workflow.effect discover describe".split(
    " ",
  );

function prepare(names: readonly string[]) {
  return `do
  local dispatch, fail = workflow.effect, error
  local function bind(name)
    return function(value)
      local reply = dispatch("call", {effect=name,input=value})
      if not reply.ok then fail(reply.error) end
      return reply.value
    end
  end
${[...builtins, ...names].map((name) => `  _ENV["${name}"] = bind("${name}")`).join("\n")}
  local original = pcall
  local function checked(ok,value,...)
    if not ok and (value == "__workflow_cancelled__"
      or value == "table.concat supports at most 10000 values"
      or value == "table.concat exceeds 1MiB output budget"
      or value == "boundary JSON budget exceeded") then fail(value) end
    return ok,value,...
  end
  function pcall(fn,...) return checked(original(fn,...)) end
end
`;
}

function syntax(source: string, prefix: string, message: string): Diagnostic {
  const error: Diagnostic = {
    code: "syntax",
    message: "Invalid Lua syntax.",
    hint: "Check expressions, quotes and matching end statements.",
  };
  const match = /^parse error at source line (\d+)$/.exec(message);
  if (match && !source.includes("\r")) {
    const index = Number(match[1]) - prefix.split("\n").length;
    const lines = source.split("\n");
    if (index >= 0 && lines[index]) {
      const start = Buffer.byteLength(lines.slice(0, index).join("\n")) + (index ? 1 : 0);
      error.span = { start, end: start + Buffer.byteLength(lines[index]) };
    }
  }
  return error;
}

/** Only the Node adapter reads the VM. Fingerprint the same bytes that execute. */
export function lua({ wasm }: { wasm?: URL } = {}): ProgramLanguage {
  let library: { identity: string; module: Promise<WebAssembly.Module> } | undefined;
  function load() {
    if (!library) {
      const bytes = readFileSync(
        wasm ??
          createRequire(import.meta.url).resolve("@sweatpan.ts/codemode-runtime-lua/library.wasm"),
      );
      const module = WebAssembly.compile(bytes);
      void module.catch(() => {});
      library = { identity: createHash("sha256").update(bytes).digest("hex"), module };
    }
    return library;
  }
  const loadModule = () => load().module;
  return {
    language: "lua",
    failureConvention: "pcall returns false and {code, message} on call failure.",
    fingerprint: () => load().identity,
    checkName(id, name) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || reserved.has(name)) {
        throw new Error(id + ": invalid or reserved Lua name " + name);
      }
    },
    failure(error) {
      if (error instanceof LuaFailure) {
        const value = error.value;
        if (
          value &&
          typeof value === "object" &&
          "code" in value &&
          typeof value.code === "string"
        ) {
          const failure = callFailure(value.code);
          if (failure) {
            return failure;
          }
        }
        return typeof value === "string" && /budget|10000 values|boundary JSON/.test(value)
          ? limit
          : { code: "lua-error", message: "Lua could not finish the program." };
      }
      if (
        error instanceof Error &&
        /budget exceeded|Lua yielded outside cleanup/.test(error.message)
      ) {
        return limit;
      }
      return undefined;
    },
    bind(names) {
      const prefix = prepare(names);
      const authorBytes = 64000 - Buffer.byteLength(prefix);
      if (authorBytes <= 0) {
        throw new Error("Bindings leave no room for authored source");
      }
      return {
        identity: prefix,
        operations,
        limits: {
          preparedBytes: 64000,
          authorBytes,
          vmBytes: 32 * 1024 * 1024,
          wireBytes,
          fuel: 20000000,
          depth: 32,
          values: 10000,
          concatValues: 10000,
          concatBytes: 1048576,
        },
        *validate(runtime, source, input) {
          const text = prefix + source;
          if (
            Buffer.byteLength(source) > authorBytes ||
            Buffer.byteLength(JSON.stringify({ source: text, action: "start", input })) > wireBytes
          ) {
            return {
              code: "limit",
              message:
                "Reduce source or input size. Source allowance: " + authorBytes + " UTF-8 bytes.",
              hint: "Reduce source or input size.",
            };
          }
          const validated = yield* createLuaValidator(runtime, loadModule).validate({
            language: "lua",
            text,
          });
          return validated.valid
            ? undefined
            : syntax(source, prefix, validated.diagnostics[0]?.message ?? "");
        },
        *prepare<Y>(runtime: Runtime<Y>, source: string, input: unknown) {
          const kernel = createLuaKernel<ProgramResult, CapabilityRequest, Y>(runtime, {
            loadModule,
            decodeRequest(value) {
              const decoded = envelope.safeParse(value);
              return decoded.success && portable(decoded.data.request)
                ? decoded.data.request
                : { effect: "", input: null };
            },
            decodeResult(value) {
              return portable(value)
                ? { state: "completed", value }
                : { state: "failed", diagnostic: refusal("invalid-result").error };
            },
          });

          return yield* kernel.prepare(prefix + source, input);
        },
      };
    },
  };
}
