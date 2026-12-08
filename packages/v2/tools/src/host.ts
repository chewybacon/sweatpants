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
  InvocationDriver,
  InvocationInteraction,
  InvocationProgram,
  InvocationResolveOptions,
  InvocationStep,
  ToolHost,
  ToolHostMethods,
  ToolHostOptions,
  ToolHostSnapshot,
  ToolInput,
  ToolInteractionRecord,
  ToolResult,
  ToolRunContext,
} from "./contracts/host.ts";
import type { ToolSession, ToolSessionOptions } from "./contracts/internal.ts";
import { createToolSession } from "./session.ts";
import { InvocationError } from "./invocation-error.ts";
import { createInvocationDriver } from "./invocation.ts";
import { collectInvocationTools } from "./invocation-catalog.ts";
import { isAuthoredTool } from "./define-tool.ts";
import { toolSample } from "./sampling.ts";
import { installToolRouting } from "./middleware.ts";
import {
  declaredInteraction,
  InteractionReplyInvalid,
  respondToInteraction,
} from "./interaction-request.ts";
import { createToolInteractionStream } from "./interaction-stream.ts";
import { childHostingResult, type HostedResult } from "@sweatpan.ts/hosting";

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
    if (!stored.admission) {
      if (stored.status === "running" && stored.revision === 0) {
        return undefined;
      }
      throw new Error("Cannot access a root invocation without root admission");
    }
    return { journal, stored };
  }
  function* openAdmitted<R>(tool: { readonly id: string }, execution: string) {
    const opened = yield* openJournal<R>(tool, execution);
    if (!opened) {
      throw new InvocationError("MISSING", { target: { execution, program: tool.id } });
    }
    return opened.journal;
  }
  function runSession<T extends InvocationProgram>(
    tool: T,
    binding: Pick<ToolSessionOptions<unknown, unknown, ToolResult<T>, Y>, "journal" | "child">,
  ): Operation<HostedResult<ToolResult<T>, CapabilityRequest>, Y> {
    // InvocationProgram is a structural view of ToolDefinition; runtime admission enforces schema/result alignment.
    return createToolSession(runtime, tool as never, {
      placement: options.placement,
      recovery: options.recovery,
      ...binding,
      matches: options.storage.matches,
      configure: (context) => configureChildren(context, tool),
    }).run() as Operation<HostedResult<ToolResult<T>, CapabilityRequest>, Y>;
  }
  function* configureChildren(
    session: ToolSession<unknown, unknown, unknown, Y>,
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
    if (options.sample) {
      yield* session.effects.install(toolSample, options.sample);
    }
    if (options.configure) {
      const context: ToolRunContext<Y> = {
        tool: definition,
        journal: session.journal,
        effects: session.effects,
        acquisition: session.acquisition,
        recovery: session.recovery,
        host: session.host,
      };
      yield* options.configure(context);
    }
  }
  const methods: ToolHostMethods<Y> = {
    respond: (tool, execution, reply) =>
      runtime.composition.scoped(function* () {
        const catalog = collectInvocationTools(tool);
        const target = reply.target ?? { execution, program: tool.id };
        const journal = yield* openAdmitted(tool, execution);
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
              throw new InvocationError("PROGRAM_MISMATCH", { target });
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
        const journal = yield* openAdmitted(tool, execution);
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
            key: item.key,
            grant: item.grant,
            request: { effect: item.declaration.id, input: item.input },
          });
        }
      }),
    resolve: <T extends InvocationProgram>(
      tool: T,
      execution: string,
      resolveOptions?: InvocationResolveOptions<ToolInput<T>>,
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
    invoke: <T extends InvocationProgram>(tool: T, execution: string, input: ToolInput<T>) =>
      runtime.composition.scoped(function* () {
        yield* api.operations.resolve(tool, execution, { input: { value: input } });
        return yield* api.operations.run(tool, execution);
      }),
    run: function* <T extends InvocationProgram>(tool: T, execution: string) {
      // Close the run's storage before projecting: child-wait discovery opens its own.
      const result = yield* runtime.composition.scoped(function* () {
        // Reject conflicting declared child tool IDs before running configure or acquiring a Guest.
        collectInvocationTools(tool);
        const journal = yield* openAdmitted<ToolResult<T>>(tool, execution);
        return yield* runSession(tool, { journal });
      });
      return yield* projectStep(api.operations, tool, execution, result);
    },
    read: <T extends InvocationProgram>(tool: T, execution: string) =>
      runtime.composition.scoped(function* () {
        const opened = yield* openJournal<ToolResult<T>>(tool, execution);
        if (!opened) {
          return undefined;
        }
        const { history: _history, ...snapshot } = opened.stored;
        const interactionHistory = yield* readInteractions(tool, opened.stored);
        return { ...snapshot, interactionHistory } satisfies ToolHostSnapshot<ToolResult<T>>;
      }),
  };
  const api: Api<ToolHostMethods<Y>, Y> = runtime.composition.createApi<ToolHostMethods<Y>>(
    options.name,
    methods,
  );
  const drive: ToolHost<Y>["drive"] = <T extends InvocationProgram>(
    tool: T,
    execution: string,
    driveOptions?: {
      readonly input?: ToolInput<T>;
      readonly mode?: "create-or-resume" | "create-only" | "resume-only";
    },
  ): Operation<InvocationDriver<ToolResult<T>, Y>, Y> => {
    const hasInput = driveOptions !== undefined && Object.hasOwn(driveOptions, "input");
    const resolveOptions =
      hasInput || driveOptions?.mode !== undefined
        ? {
            input: hasInput ? { value: driveOptions.input as ToolInput<T> } : undefined,
            mode: driveOptions?.mode,
          }
        : undefined;
    return createInvocationDriver(runtime, api.operations, tool, execution, resolveOptions);
  };
  return {
    ...api,
    drive,
  };
}

/** Project one hosted result into a step. Child and yielded stops discover waits through
 * the host's `interactions` dispatch, so `around({ interactions })` observes them. */
function* projectStep<Y, T extends InvocationProgram>(
  host: ToolHostMethods<Y>,
  tool: T,
  execution: string,
  result: HostedResult<ToolResult<T>, CapabilityRequest>,
): Operation<InvocationStep<ToolResult<T>>, Y> {
  const program = tool.id;
  if (result.state === "completed") {
    return { done: true, state: "completed", value: result.value };
  }
  if (result.state === "cancelled") {
    const base = { done: true as const, state: "cancelled" as const, reason: result.reason };
    return result.failure === undefined ? base : { ...base, failure: result.failure };
  }
  if (result.state === "waiting") {
    const { key, request } = declaredInteraction(program, tool, result.pending.request);
    return {
      done: false,
      state: "waiting",
      interactions: [{ target: { execution, program }, key, grant: result.grant, request }],
    };
  }
  const interactions =
    result.state === "child" || result.state === "yielded"
      ? yield* host.interactions(tool, execution)
      : [];
  if (result.state === "child" && result.reason === "waiting" && interactions.length > 0) {
    return {
      done: false,
      state: "waiting",
      stop: { state: "child", childId: result.childId, reason: "waiting" },
      interactions: [interactions[0]!, ...interactions.slice(1)],
    };
  }
  return { done: false, state: "stopped", stop: result, interactions };
}

/** Project declared elicitations from accepted history while the connection is open. */
function* readInteractions<R, Y>(
  tool: { readonly elicits: Record<string, EffectDefinition> },
  stored: Stored<R, Y>,
): Operation<ToolInteractionRecord[], Y> {
  const declared = new Set(Object.values(tool.elicits).map((effect) => effect.id));
  if (declared.size === 0) {
    return [];
  }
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
