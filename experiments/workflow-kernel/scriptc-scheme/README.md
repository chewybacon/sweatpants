# ScriptC frontend → Scheme experiment

This experiment runs a pinned ScriptC frontend, records its real IR, projects the
review generator into our verified Scheme IR, and executes it through the v2-owned
Hoot machine. It changes neither the production compiler nor either kernel.

Use the [shared compiler contract](../../../packages/v2/codemode-compiler/README.md)
for the current module format and the [Lua](../../../packages/v2/codemode-compiler-lua/README.md)
and [Scheme](../../../packages/v2/codemode-compiler-scheme/README.md) guides for linking.
The fixtures here exercise capture, approval, cancellation and cleanup under
Effect and Effection. Regenerating a fixture changes the source evidence used
by its tests. Use the live runners to try edits without replacing it.

## Reproduce the frontend extraction

See the [ScriptC dependency policy](../../../packages/v2/codemode-compiler-frontend-typescript/README.md#dependency-and-upgrade-policy) before upgrading.

From this repository, with Node 24.22.0 and workspace dependencies installed:

```sh
node --conditions=development --import tsx experiments/workflow-kernel/scriptc-scheme/extract.mjs
pnpm --filter @sweatpan.ts/acceptance test __tests__/applications/scriptc-scheme.acceptance.test.ts
```

For the imported helper and typed workflow, run the following from the repository root.

```sh
node --conditions=development --import tsx experiments/workflow-kernel/scriptc-scheme/extract-workflow.mjs
pnpm exec tsc --ignoreConfig --noEmit --strict --target es2022 --module nodenext --allowImportingTsExtensions --skipLibCheck experiments/workflow-kernel/scriptc-scheme/workflow/review.workflow.ts experiments/workflow-kernel/scriptc-scheme/contract.typecheck.mts
pnpm --filter @sweatpan.ts/acceptance test __tests__/applications/scriptc-scheme.acceptance.test.ts
```

The recorded path checks source and IR hashes. Only absolute source paths
are normalized. Passing fixture tests alone cannot verify fresh compilation.

The [projector](project.mjs) handles the recorded generator and lifted closure.
It skips module initialization and interprets yields as workflow exchanges.
Do not rely on import side effects or general JavaScript generator semantics.

## Live frontend path

```sh
node --conditions=development --import tsx experiments/workflow-kernel/scriptc-scheme/run-live.mjs
```

This manual integration runner uses `live.mjs`, a live implementation of the
TypeScript frontend contract. It does not read `review.ir.json`, normalized source
or provenance. It admits the current source graph, invokes the installed ScriptC
adapter, projects to the shared S-expressions, JSON-round-trips the module, emits
through the Scheme target, and runs the real kernel with explicit effect grants.

To run the Lua path, use the same installed frontend.

```sh
mise exec node@24.22.0 -- node --conditions=development --import tsx experiments/workflow-kernel/scriptc-scheme/run-lua-live.mjs
```

The [local Cloudflare demo](cloudflare/README.md) exercises the linked Scheme path.
Compilation grants no permission to execute an effect. The host validates the
request and records its outcome. A change to compiled source requires a new
program identity.

### Authored Outcome branching

`workflow/review-outcome.workflow.ts` uses the same capability convention as typed
tools and sampling:

```ts
const decision = yield * ctx.elicit("approval", { message: title });
if (decision.ok) {
  return message("approved:", decision.value);
} else {
  return message("rejected:", decision.error);
}
```

`ctx.effect` also returns an Outcome; ignoring a domain rejection does not throw.
`ctx.elicitValue`/`ctx.effectValue` explicitly select the existing unwrap convenience.
These names are experimental authoring syntax, not new public tool methods.

Admission permits `ok`, `value` and `error` reads only from immutable locals bound
to directly yielded Outcome calls. ScriptC checks discriminated-union narrowing;
the projector recognizes the bounded `{ok:true,value:string}|{ok:false,error:string}`
shape and lowers it to ordinary shared field reads and conditional blocks. No new
kernel instruction or host reply encoding. Computed properties, arbitrary objects,
reassignment and mixing Outcome/value conveniences within one workflow reject.
General schemas, error payloads, negated/equality conditions and arbitrary TypeScript
remain outside this profile. The mixed-call restriction comes from the current
single generator next-type normalization; it is not a runtime limitation.

The hash-checked Outcome fixture is extracted through the same live compiler:

```sh
node --conditions=development --import tsx experiments/workflow-kernel/scriptc-scheme/extract-workflow.mjs --outcome
```
