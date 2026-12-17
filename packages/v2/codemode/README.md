# Code authoring and composition

`@sweatpan.ts/codemode` is the portable consumer entry point. It exposes
`CodeAuthoring`, `createCodeAuthoring`, and intentional re-exports of validation
and execution contracts. Import concrete language adapters separately; this entry
point does not load Wasm, a compiler, a model provider or a database.

```ts
const authoring = createCodeAuthoring(runtime, "authoring", {
  *describe({ bindings }) {
    return { language: "lua", instructions: describeSelectedBindings(bindings) };
  },
});
const validation = createCodeValidator(
  runtime,
  "validation",
  createLuaValidator(runtime, loadModule),
);
const guide = yield * authoring.operations.describe({ bindings: selectedDescriptions });
const checked = yield * validation.operations.validate({ language: "lua", text: source });
```

The description function and selected catalog above are application-owned. Binding
contract text may contain schema projections, but is never a validator or grant.
Authoring describes capabilities; it does not sample a model. Validation does not
admit or run a program. Scoped `around` and `install` select trusted behavior per
operation, using the existing Runtime API. No new dispatcher or ownership loop.

## Local Node environment

Use `@sweatpan.ts/codemode/node` to host a Lua playground without a chat session.

```ts
import { configureFramework } from "@sweatpan.ts/agent/infrastructure";
import { createEnvironment, lua } from "@sweatpan.ts/codemode/node";

const framework = configureFramework({ database, effects, sample, decide });
const trips = createEnvironment(framework, {
  language: lua(),
  tools: [bookFlight, summarizeTrip],
  revision: "demo-flights/1",
});
```

Mount `trips.fetch` behind your access checks. Forward request and response
headers. The client uses `ETag` and `If-Match` to reject stale control actions.
The React client calls
`usePlayground({ endpoint: "/trips", tools: [flightUI] })` from
`@sweatpan.tsx/chat`. See [the example](../../../apps/yo-workflow-v2/README.md).
The server selects `@sweatpan.ts/codemode-runtime-lua`. Install
`@sweatpan.ts/tool-build` in the build workspace. Neither optional peer is
needed for the portable entry or `@sweatpan.ts/codemode/playground`.

- **Build.** Use `toolContracts(project)` from `@sweatpan.ts/codemode/build`
  in the Vite SSR build, not the browser build. The plugin pairs each
  declaration with an expected digest and emits `contracts.json` beside the
  server. Deploy both. The built server checks the selected results without
  reading a project or loading TypeScript. Do not edit the generated asset.
- **Inference.** The shared extractor reads static tool chains with literal
  IDs. It follows the successful call result, not generator yields. A compatible
  `.output(schema)` before `.execute(...)` can refine or supply a portable
  result. Return data, not class instances or values that need conversion.
  Native invocation does not require the compiler.
- **Standalone builds.** `buildContracts(project)` returns the same data
  without Vite. To emit paired modules, use `createToolBuild(project)` from
  `@sweatpan.ts/tool-build` before transpiling. Save its `contracts` and call
  `transform(source, filename, assetUrlExpression)` on server sources. The
  expression resolves the JSON URL at runtime. An unchanged module returns
  `undefined`. A JSON file alone cannot attest which server produced it.
- **Development only.** `lua({ project })` opts into compiling the checkout
  during assembly. `lua({ project, contracts })` also compares a supplied
  artifact. The Lua adapter receives neither setting.
- **Recovery.** Set `revision` to a nonsecret identifier for the exact behavior
  of your handlers, providers, and configuration. Change it when those bindings
  change. A function's source cannot identify captured state. Without this
  attestation, a different environment instance can inspect a run and recognize
  duplicate receipts but cannot continue the run. Matching revisions do not
  override incompatible source, contracts, inventory, limits or VM bytes.
- **Nested routing.** The environment inherits [the framework's policy](../tools/README.md#select-durable-implementations).
  Admission pins that policy before the first call. Include all reachable
  choices in the host revision, even bindings installed only in a later scope.
  Changing a choice cannot retarget a pending child. It does not change the
  submission key or invalidate an accepted reply receipt.
- **Authority.** The default is one trusted local owner. To share an endpoint,
  supply `access(request)`. Return `undefined` to deny access, or return
  `{ owner, can(permission, subject) }`. Use an authenticated owner, not a
  request field. The subject is a run ID for run operations, a public alias for
  `visible` and `call`, or an effect ID for `effect`. Protect `catalog`,
  `source`, `input`, `interactions` and `respond` separately. Use distinct
  `scope` values for separate environments in one database.
- **Ownership.** Use one Node owner. Reads do not drive execution. A conflict
  requires a refresh. An `uncertain-effect` stop requires application
  reconciliation. Cancellation does not reverse accepted work.
- **Simulation.** Configure a separate framework with only simulation services,
  pass `simulation: { responders: Object.values(bookFlight.elicits) }` to
  `configureFramework`, and submit scripted replies through the regular
  interaction path. List only elicitations the participant can answer. A
  missing participant stops the run before the prompt. The environment
  checks the requested mode against its framework. A browser request
  cannot select the mode.

## Package boundaries

- **execution** owns Kernel, PreparedProgram, Guest, acquisition, checkpoints and program resolution.
- **codemode-runtime** owns source/diagnostic/validation contracts and re-exports
  the execution types useful to evaluator consumers.
- **codemode-runtime-lua** implements the current evaluator and compile-only
  validation with the pinned VM. **codemode-runtime-scheme** adapts a trusted Scheme Execution machine loader to
  Guest/Kernel/checkpoints; its compiled-tool journey reuses the existing Hoot evaluator.
- **codemode-compiler** owns the shared workflow Scheme S-expression module and
  frontend/target contracts. **codemode-compiler-frontend-typescript** declares the
  source/declaration input boundary; its implementation remains experimental.
  **codemode-compiler-scheme** wires this IR for the Scheme kernel;
  **codemode-compiler-lua** remains a reserved target adapter.
- **codemode** owns authoring guidance and higher-level consumer composition.
  The Node subpath selects the Lua adapter. The portable environment owns
  discovery, command identity, policy and the body and cleanup allowances.
- **tools/hosting/durable** retain tool declaration, grants, ownership and accepted
  history. Code mode must compose these rather than create a second replay engine.

## Proposed compiler/linker shape (not exports)

Adapt v1's CompileRequest/CompileResult, CompiledWorkflow, WorkflowCompiler,
WorkflowLinker and binding/export declarations with their actual consumer. Keep
host-capability, owned-child and linked compiled-function bindings distinct.
Artifacts must identify their format and imports; resolution verifies the pinned
program before acquisition. Compiler dependencies belong on build-time paths.
The TypeScript frontend has its own package contract. The initial portable IR
profile is workflow Scheme S-expressions; general linking remains unimplemented.
Do not copy legacy interfaces that leak Effection into portable contracts.

Inspection is optional and language-specific. The generic Kernel now prepares existing acquisition/checkpoint recipes; it does
not duplicate Guest methods. Do not imply all languages support checkpoints,
critical regions or lexical inspection. Re-export existing contracts directly.

## Evidence and remaining assembly

`codemode-authoring.acceptance.test.ts` exercises both native runtimes: scoped
guidance, a scripted author's invalid/corrected source, compile-only validation,
real Lua execution through grants and SQLite hosting, accepted replay, scoped
validation policy and infrastructure failures. Source and emitted declarations are
checked by the landing gate. No live model or browser is involved.

The portable authoring test uses a fixed program identity. The Node environment
instead binds each submission to its owner, source, input, and deployment. It
records accepted exchanges in SQLite. It checks the run and accepted history
prefix before using a Lua checkpoint. A missing or foreign checkpoint falls
back to replay. The programmable environment acceptance tests cover browser
reconnection, simulation, shared tools, and failure during issuance. They use
the packaged Lua VM and no live model.
