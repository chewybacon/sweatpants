# Playground language parity

The composer selects the language for the next task. The message stays unchanged.
`src/chat/authoring.ts` sends the selection and language-specific authoring policy;
`src/server/cloudflare.ts` selects the model-facing inventory through
`src/workflow/agent.ts`. Both durable tools remain registered so earlier work can
resume. The selection is disabled during an active task and remembered per thread
in this browser. The authoritative execution language is the journaled tool call.

## Current capabilities

| Capability | Scheme Playground | Lua Playground | Source and evidence |
| --- | --- | --- | --- |
| Model authors, validates, then executes source | Supported | Supported | `src/workflow/scheme/tool.ts`, `src/workflow/lua/tool.ts`; `src/chat/__tests__/authoring.test.ts`, `src/workflow/__tests__/language.test.ts`, Lua `__tests__/validation.test.ts` |
| Questions, replies, sequential loops and branches | Supported | Supported | Both tool adapters invoke the shared `src/workflow/tools/ask.ts`; both `__tests__/durability.test.ts` suites; real-provider browser evidence below |
| Journaled random choice, pending reply recovery | Supported | Supported | `src/workflow/random.ts`; both durability suites verify accepted random result and journal prefix survive reconstruction |
| Sampling, decisions, documents | Wired to shared contracts | Wired to shared contracts | Both tool adapters; `src/workflow/sampling.ts`, `decisions.ts`, `tools/documents.ts`; shared contract tests. Lua end-to-end coverage of these capabilities remains to be added |
| Child authored workflows | Supported (`invoke`) | Not implemented | Scheme tool and durability tests; Lua reference explicitly excludes invocation |
| Source and execution timeline | Supported | Supported | `src/chat/tool-view.tsx`, `workflow-activity.tsx`, `__tests__/tool-view.test.tsx` |
| Static program map | Supported | Not implemented | `src/chat/scheme-flow.ts`; Lua shows its source and runtime timeline |
| Concurrent spawn/join/all/race | Not in Playground | Experimental, test-only | `experiments/workflow-kernel/scoped-handoffs/`; separate evaluator, not used by either Playground tool |
| Shutdown-safe timers/deadlines | Not implemented | Not implemented | Scoped-handoffs timer contracts fail closed; no timer wakeup driver |

Lua runs ordinary Lua syntax in Piccolo/Wasm with a deliberately limited library:
`assert`, `type`, `pcall`, `error`, JSON helpers and the registered capabilities.
There is no `math`, `string`, `table`, IO, import, or coroutine library. Scheme's
supported forms and procedures are generated in `@sweatpants/flowmode-runtime-scheme/language`.
Neither demo is a general-purpose security sandbox.

Playground recovery uses the existing durable-tool replay protocol for both
languages. Lua commands use fresh Wasm instances and portable VM state between
steps; this does not claim that Playground persists a Lua continuation as an
authority checkpoint. The separate Execution inspector exercises that integration.

## Keep this matrix honest

When adding a capability, update its authoring reference, add a test through the
public tool and real journal, then update this table with the test path. A kernel
experiment is not demo support until the Playground adapter consumes it. For
runtime placement changes, add or run workerd recovery coverage. For authoring
changes, submit the same natural-language task through each composer selection
with a real model, inspect the authored source, interact, reload while waiting,
and verify the completed result. Record provider, runtime, thread URL and evidence;
never count a scripted model as app validation.

Run `pnpm -C apps/yo-workflow test`, `pnpm -C apps/yo-workflow check`, and `pnpm land`
for a broad change. Compiler/kernel changes additionally require their local
conformance suites. Record failures and not-run gates separately.

## Execution inspector parity

The Execution page preserves its confirmation demo: a model-authored caller invokes
`review_draft`, waits for approval and suspended `ensure` cleanup, then invokes the
uncompiled `send_announcement` host tool. The language selector controls both caller
authoring and execution. Both developer artifacts come from the same TypeScript
`apps/yo-workflow/execution/review-draft.workflow.ts`; the SDK
DurableTool export remains distinct from those compiled artifacts.

| Capability | Scheme Execution | Lua Execution | Source and evidence |
| --- | --- | --- | --- |
| Same compiled TypeScript tool and host-tool interop | Supported | Supported | `tsdown-authoring/tsdown.config.mjs`, `tsdown-authoring/__tests__/runtime.mjs`; app `execution/{scheme,lua,service-core}.mjs` |
| Approval, decline, cancellation, suspended ensure cleanup | Supported | Supported | App `execution/__tests__/service.mjs`; `lua-compiler/__tests__/runtime.mjs` also covers throw and cleanup failure |
| Fresh-instance checkpoint restore at approval and cleanup | Supported | Supported | Artifact runtime tests; real workerd browser runs below |
| Source, call stack, raw checkpoint, boundary timeline | Supported | Supported | `src/execution/ExecutionInspector.tsx`; Hoot inspection tests and `flowmode-runtime-lua` kernel inspection |
| Lexical environments and scope/unwind projection | Supported | Not implemented | `ExecutionInspection.availability`; Lua explicitly reports unavailable |
| Scoped scheduler and durable timers | Not integrated | Not integrated | Separate `scoped-handoffs` experiment; timer driver not implemented |

Execution lifecycle traces use kernel/execution middleware for both languages
(`execution/diagnostics.mts`). The shared runtime composes middleware around the
existing live handle; adapters no longer emit observer callbacks. Optional
`execution.inspect()` supplies detached evaluator diagnostics on demand. Scheme
projects its machine snapshot; Lua projects portable state and continues to mark
lexical environments and unwind inspection unavailable. Middleware failures
propagate; diagnostics never authorize checkpoint restoration.

For changes here, run `pnpm -C apps/yo-workflow execution:test` as well as app checks.
Retain the same developer source and public tool contracts across languages; do not
replace the compiled artifact with a handwritten equivalent. Browser validation
must restore at both suspension points, observe an empty outbox during cleanup,
and verify one host receipt after release.

`src/__tests__/execution-composition.acceptance.test.ts` drives the public
Execution service through Test Rig's in-process and HTTP bindings. Both languages
retain approval and cleanup across service replacement with the journal and
serialized app state preserved, settle cancellation, and produce one host receipt
only after cleanup release. The same suite verifies operation middleware observes
fresh and restored executions. Its fixture compiles the real SDK developer tool
through the public compiler packages; it supplies deterministic caller source,
not a model-authoring or browser-validation claim.

## Automatic compiler integration

The shared frontend and Scheme/Lua targets now live in `packages/flowmode-compiler*`.
Execution's Cloudflare worker imports the ordinary SDK tool; `workflowPlugin()` in
Astro's Vite configuration attaches both artifacts, and the selected language
chooses its compiled definition. The Node conformance adapter retains standalone
artifact imports to verify compiler-free artifact consumption.

The Vite tests exercise edits, invalid source, recovery, type dependency changes,
inline execute generators and production builds. Persisted Execution runs pin the
program digest and explicitly reject loading changed code (`workflow_source_changed`).
This adds no hot migration of continuations and promotes no experimental evaluator,
structured scheduler or timer capability.

## Runtime package ownership

`flowmode-runtime-lua` owns the Piccolo VM, evaluation port, portable state codec,
kernel and replay loop. The app retains capability schemas, sampling/decision
policy, authoring prompts and UI events. `flowmode-runtime-scheme` owns both the
existing Playground session evaluator and the separate Execution checkpoint
kernel. This package move does not replace either Scheme language implementation.
Both runtime packages own reproducible Wasm build inputs and generated assets;
app loaders no longer depend on experiment build output directories.

The shared backend still uses `createWorkflowProgramDriver`. Playground recovery
remains durable-tool replay; Execution remains the continuation-checkpoint consumer.
No scheduler, timer, or additional Lua inspection capabilities are introduced.
