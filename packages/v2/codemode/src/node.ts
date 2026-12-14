import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { lua as luaAdapter } from "@sweatpan.ts/codemode-runtime-lua/node";
import { refusal, type ProgramLanguage } from "@sweatpan.ts/codemode-runtime/program";
import type { InvocationProgram } from "@sweatpan.ts/tools";
import {
  createPortableHost,
  type PortableServices,
  type Contracts,
} from "@sweatpan.ts/tools/portable";
import { createHandler } from "./environment/handler.ts";
import { Fault, diagnostic, incompatible, type Options } from "./environment/types.ts";

type BuildInputs = { project?: string | URL; contracts?: Contracts };

export function lua({ wasm, ...build }: BuildInputs & { wasm?: URL } = {}) {
  return { adapter: luaAdapter({ wasm }), ...build };
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function hash(value: unknown) {
  return digest(JSON.stringify(value));
}

// Explicit source-checkout compatibility only. Paired servers do not resolve
// the optional build peer, even when reading an external artifact.
function buildFromCheckout(project: string | URL): Contracts {
  const build: { buildContracts(project: string | URL): Contracts } = createRequire(
    import.meta.url,
  )("@sweatpan.ts/tool-build");
  return build.buildContracts(project);
}

// This storage namespace predates the language boundary. Never derive a
// submission address from the current adapter or build: retries must find
// earlier receipts even when this deployment cannot advance the old run.
const address = {
  program: "codemode/lua/1",
  forCommand: (scope: string, commandId: string) => "lua:" + hash([scope, commandId]),
  valid: (id: string) => /^lua:[0-9a-f]{64}$/.test(id),
};

type Assembly = Omit<Options, "language"> & {
  language: ProgramLanguage | ReturnType<typeof lua>;
  tools: readonly InvocationProgram[];
};

export function createEnvironment<Y>(framework: PortableServices<Y>, options: Assembly) {
  const { language: selection, tools, ...policy } = options;
  const {
    adapter: language,
    project,
    contracts,
  } = "adapter" in selection ? selection : { adapter: selection };
  const names = new Set<string>();
  for (const tool of tools) {
    const name = tool.name ?? tool.id;
    language.checkName(tool.id, name);
    if (names.has(name)) {
      throw new Error(tool.id + ": duplicate name " + name);
    }
    names.add(name);
  }
  // Check maximum generated size before opening a project or any services.
  language.bind([...names].sort());
  const development = project && tools.length ? buildFromCheckout(project) : undefined;
  const functions = createPortableHost(framework, tools, {
    digest,
    refusal,
    development,
    supplied: contracts,
    incompatible(): never {
      throw new Fault("host-error", incompatible);
    },
    missing(): never {
      throw new Fault(
        "host-error",
        diagnostic("missing-binding", "A required service or participant is not installed."),
      );
    },
  });
  return createHandler(
    {
      runtime: framework.runtime,
      storage: framework.storage,
      simulation: framework.simulation,
      implementation: framework.implementation,
      address,
      functions,
      hash,
      same: isDeepStrictEqual,
    },
    { ...policy, language },
  );
}
