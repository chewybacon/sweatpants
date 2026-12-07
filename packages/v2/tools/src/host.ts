import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Api, Operation } from "@standard-durability/core";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import {
  JournalAuthorityError,
  JournalProgramMismatch,
  type JournalAuthorityReason,
  type OwnedJournal,
} from "@sweatpan.ts/durable";
import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  ToolDefinition,
  InvocationDriver,
  InvocationInteraction,
  InvocationProgram,
  InvocationReply,
  ToolHost,
  ToolHostMethods,
  ToolHostOptions,
  ToolHostSnapshot,
  ToolInteractionRecord,
  ToolRunContext,
  ToolSessionOptions,
} from "./contracts.ts";
import { createToolSession } from "./session.ts";
import { InvocationError } from "./invocation-error.ts";
import { createInvocationDriver } from "./invocation.ts";
import { collectInvocationTools } from "./invocation-catalog.ts";
import { isAuthoredTool } from "./define-tool.ts";
import { installToolRouting } from "./middleware.ts";
import {
  InteractionReplyInvalid,
  respondToInteraction,
  snapshotReply,
} from "./interaction-request.ts";
import { createToolInteractionStream } from "./interaction-stream.ts";
import { childHostingResult } from "@sweatpan.ts/hosting";

type Journal<R, Y> = OwnedJournal<R, CapabilityRequest, unknown, string, unknown, Y>;
type Stored<R, Y> = ReturnType<Journal<R, Y>["read"]> extends Operation<infer T, Y> ? T : never;

const authorityCodes: Record<
  JournalAuthorityReason,
  "GRANT_UNKNOWN" | "GRANT_REVOKED" | "REPLY_CONFLICT" | "TARGET_OUTSIDE_TREE"
> = {
  "unknown-grant": "GRANT_UNKNOWN",
  "revoked-grant": "GRANT_REVOKED",
  "conflicting-outcome": "REPLY_CONFLICT",
  "outside-subtree": "TARGET_OUTSIDE_TREE",
};

/** One configured host for direct tool invocation. Each command opens storage in an
 * inherited child scope and verifies execution/program identity before any work. */
export function createToolHost<Y>(runtime: Runtime<Y>, options: ToolHostOptions<Y>): ToolHost<Y> {
  function* acquireStore(execution: string, program: string) {
    const store = yield* options.storage.acquire(execution, program);
    if (store.id !== execution) {
      throw new Error("Tool host store does not match execution");
    }
    return store;
  }
  function* openJournal<R>(tool: { readonly id: string }, execution: string) {
    const store = yield* acquireStore(execution, tool.id);
    // Program identity is checked below; it pins the stored result type.
    const journal = store.open() as Journal<R, Y>;
    const stored = yield* runtime.composition.catchError(
      () => journal.read(),
      function* (error) {
        if (error instanceof JournalProgramMismatch) {
          throw new InvocationError("PROGRAM_MISMATCH", {
            cause: error,
            target: { execution, program: tool.id },
          });
        }
        throw error;
      },
    );
    if (journal.id !== execution) {
      throw new Error("Tool host journal does not match execution");
    }
    if (stored.program !== tool.id) {
      throw new InvocationError("PROGRAM_MISMATCH", {
        target: { execution, program: tool.id },
      });
    }
    return { journal, stored };
  }
  function isUncreated(stored: {
    readonly admission?: { readonly input: unknown };
    readonly status: string;
    readonly revision: number;
  }) {
    return !stored.admission && stored.status === "running" && stored.revision === 0;
  }
  function* openAdmitted<R>(tool: { readonly id: string }, execution: string) {
    const opened = yield* openJournal<R>(tool, execution);
    if (!opened.stored.admission) {
      if (isUncreated(opened.stored)) {
        throw new InvocationError("MISSING", { target: { execution, program: tool.id } });
      }
      throw new Error("Cannot access a root invocation without root admission");
    }
    return opened;
  }
  function runSession<
    S extends StandardSchemaV1,
    D extends Record<string, EffectDefinition>,
    L extends Record<string, EffectDefinition>,
    R,
  >(
    tool: ToolDefinition<S, D, L, R>,
    binding: Pick<ToolSessionOptions<unknown, unknown, R, Y>, "journal" | "child">,
  ) {
    return createToolSession(runtime, tool, {
      placement: options.placement,
      recovery: options.recovery,
      ...binding,
      matches: options.storage.matches,
      configure: (context) => configureChildren(context, tool),
    }).run();
  }
  function* configureChildren(
    session: ToolRunContext<Y>,
    definition: InvocationProgram,
  ): Operation<void, Y> {
    const installed = new Set<string>();
    for (const capability of Object.values(definition.capabilities)) {
      if (!isAuthoredTool(capability) || installed.has(capability.id)) {
        continue;
      }
      installed.add(capability.id);
      yield* installToolRouting(runtime, session.host, session.journal, {
        tool: capability,
        *run(child) {
          const result = yield* runSession(capability, {
            journal: child.journal,
            child: child.link,
          });
          return childHostingResult(result);
        },
      });
    }
    if (options.configure) {
      yield* options.configure(session, definition);
    }
  }
  const api: Api<ToolHostMethods<Y>, Y> = runtime.composition.createApi<ToolHostMethods<Y>>(
    options.name,
    {
      respond: (tool, execution, reply) =>
        runtime.composition.scoped(function* () {
          const catalog = collectInvocationTools(tool);
          const target = reply.target ?? { execution, program: tool.id };
          const { journal } = yield* openAdmitted(tool, execution);
          return yield* runtime.composition.catchError(
            function* () {
              const child =
                target.execution === execution
                  ? undefined
                  : yield* journal.openDescendantInteractions(target.execution);
              if ((child?.link.program ?? tool.id) !== target.program) {
                throw new InvocationError("PROGRAM_MISMATCH", { target });
              }
              const contract = catalog.get(target.program);
              if (!contract) {
                throw new Error(`Unknown interaction program: ${target.program}`);
              }
              const interactions = child?.journal.interactions ?? journal.interactions;
              return yield* respondToInteraction(runtime, interactions, contract, reply);
            },
            function* (error) {
              if (error instanceof InteractionReplyInvalid) {
                throw new InvocationError("REPLY_INVALID", {
                  cause: error.cause ?? error,
                  target,
                });
              }
              if (error instanceof JournalAuthorityError) {
                throw new InvocationError(authorityCodes[error.reason], { cause: error, target });
              }
              throw error;
            },
          );
        }),
      interactions: (tool, execution) =>
        runtime.composition.scoped(function* () {
          const catalog = collectInvocationTools(tool);
          const { journal } = yield* openAdmitted(tool, execution);
          const stream = createToolInteractionStream(runtime.composition, journal, catalog);
          const subscription = yield* stream;
          const interactions: InvocationInteraction[] = [];
          while (true) {
            const next = yield* subscription.next();
            if (next.done) {
              return interactions;
            }
            const item = next.value;
            interactions.push({
              target: { execution: item.execution, program: item.program },
              grant: item.grant,
              request: { effect: item.declaration.id, input: item.input },
            });
          }
        }),
      resolve: <
        S extends StandardSchemaV1,
        D extends Record<string, EffectDefinition>,
        L extends Record<string, EffectDefinition>,
        R,
      >(
        tool: ToolDefinition<S, D, L, R>,
        execution: string,
        resolveOptions?: {
          readonly input?: { readonly value: StandardSchemaV1.InferInput<S> };
          readonly mode?: "create-or-resume" | "create-only" | "resume-only";
        },
      ) =>
        runtime.composition.scoped(function* () {
          // Reject conflicting declared child tool IDs before persisting admission.
          collectInvocationTools(tool);
          const program = tool.id;
          const target = { execution, program };
          const mode = resolveOptions?.mode ?? "create-or-resume";
          let input:
            | { readonly supplied: false }
            | { readonly supplied: true; readonly value: unknown } = { supplied: false };
          if (resolveOptions?.input) {
            const value = resolveOptions.input.value;
            const parsed = yield* runtime.fromPromise(async () =>
              tool.context["~standard"].validate(value),
            );
            if (parsed.issues) {
              throw new InvocationError("INPUT_INVALID", {
                cause: parsed.issues,
                target,
              });
            }
            input = { supplied: true, value: parsed.value };
          }
          const store = yield* acquireStore(execution, program);
          const result = yield* store.resolve({ mode, input });
          if (!result.ok) {
            throw new InvocationError(result.code, { target });
          }
        }),
      invoke: <
        S extends StandardSchemaV1,
        D extends Record<string, EffectDefinition>,
        L extends Record<string, EffectDefinition>,
        R,
      >(
        tool: ToolDefinition<S, D, L, R>,
        execution: string,
        input: StandardSchemaV1.InferInput<S>,
      ) =>
        runtime.composition.scoped(function* () {
          yield* api.operations.resolve(tool, execution, { input: { value: input } });
          return yield* api.operations.run(tool, execution);
        }),
      run: <
        S extends StandardSchemaV1,
        D extends Record<string, EffectDefinition>,
        L extends Record<string, EffectDefinition>,
        R,
      >(
        tool: ToolDefinition<S, D, L, R>,
        execution: string,
      ) =>
        runtime.composition.scoped(function* () {
          // Reject conflicting declared child tool IDs before running configure or acquiring a Guest.
          collectInvocationTools(tool);
          const { journal } = yield* openAdmitted<R>(tool, execution);
          return yield* runSession(tool, { journal });
        }),
      read: <
        S extends StandardSchemaV1,
        D extends Record<string, EffectDefinition>,
        L extends Record<string, EffectDefinition>,
        R,
      >(
        tool: ToolDefinition<S, D, L, R>,
        execution: string,
      ) =>
        runtime.composition.scoped(function* () {
          const { stored } = yield* openJournal<R>(tool, execution);
          if (!stored.admission) {
            if (isUncreated(stored)) {
              return undefined;
            }
            throw new Error("Cannot access a root invocation without root admission");
          }
          const { history: _history, ...snapshot } = stored;
          const interactionHistory = yield* readInteractions(tool, stored);
          return { ...snapshot, interactionHistory } satisfies ToolHostSnapshot<R>;
        }),
    },
  );
  const operations: ToolHostMethods<Y> = {
    ...api.operations,
    // Lazy pre-dispatch normalization: detach once before scoped middleware can suspend.
    *respond(tool, execution, reply: InvocationReply) {
      return yield* api.operations.respond(
        tool,
        execution,
        snapshotReply(reply, { execution, program: tool.id }),
      );
    },
  };
  const drive: ToolHost<Y>["drive"] = <
    S extends StandardSchemaV1,
    D extends Record<string, EffectDefinition>,
    L extends Record<string, EffectDefinition>,
    R,
  >(
    tool: ToolDefinition<S, D, L, R>,
    execution: string,
    ...rest: [] | [StandardSchemaV1.InferInput<S>]
  ): Operation<InvocationDriver<R, Y>, Y> =>
    createInvocationDriver(
      runtime,
      operations,
      tool,
      execution,
      rest.length > 0 ? { value: rest[0] as StandardSchemaV1.InferInput<S> } : undefined,
    );
  return {
    ...api,
    operations,
    drive,
  };
}

/** Project declared elicitations from accepted history while the connection is open. */
function* readInteractions<R, Y>(
  tool: { readonly elicits: Record<string, EffectDefinition> },
  stored: Stored<R, Y>,
): Operation<ToolInteractionRecord[], Y> {
  const declared = new Set(Object.values(tool.elicits).map((effect) => effect.id));
  const interactions: ToolInteractionRecord[] = [];
  const { history } = stored;
  for (let offset = 0; offset < history.end.position; ) {
    const page = yield* history.read(offset, 128);
    if (!page.length) {
      throw new Error("Incomplete tool interaction history");
    }
    for (const entry of page) {
      if (!declared.has(entry.request.effect)) {
        continue;
      }
      const base = {
        sequence: entry.sequence,
        effect: entry.request.effect,
        input: entry.request.input,
      };
      if (!entry.outcome.ok) {
        interactions.push({ ...base, state: "failed", error: entry.outcome.error });
        continue;
      }
      const value = entry.outcome.value;
      if (value && typeof value === "object" && "ok" in value) {
        if (value.ok === true && "value" in value) {
          interactions.push({
            ...base,
            state: "replied",
            outcome: { ok: true, value: value.value },
          });
          continue;
        }
        if (value.ok === false && "error" in value) {
          interactions.push({
            ...base,
            state: "replied",
            outcome: { ok: false, error: value.error },
          });
          continue;
        }
      }
      throw new Error("Invalid accepted tool Outcome");
    }
    offset = page.at(-1)!.sequence + 1;
  }
  if (
    stored.status === "running" &&
    stored.pending &&
    declared.has(stored.pending.request.effect)
  ) {
    interactions.push({
      sequence: stored.pending.sequence,
      ...stored.pending.request,
      state:
        stored.interaction?.state === "waiting"
          ? "waiting"
          : stored.interaction?.state === "invalidated"
            ? "cancelled"
            : "blocked",
    });
  } else if (
    stored.cancellation &&
    declared.has(stored.cancellation.request.effect) &&
    !interactions.some((item) => item.sequence === stored.cancellation!.position)
  ) {
    interactions.push({
      sequence: stored.cancellation.position,
      ...stored.cancellation.request,
      state: "cancelled",
    });
  }
  return interactions;
}
