import type { Api, Operation } from "@standard-durability/core";
import type { CapabilityRequest } from "@sweatpan.ts/core";
import { interactionRecords, readToolEvents } from "./interaction-history.ts";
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
  ToolResult,
} from "./contracts/host.ts";
import type { ToolProgram } from "./contracts/authoring.ts";
import { normalizeInput } from "./admission.ts";
import { createToolRunner } from "./routing.ts";
import { InvocationError } from "./invocation-error.ts";
import { createInvocationDriver } from "./invocation.ts";
import { collectInvocationTools } from "./invocation-catalog.ts";
import { InteractionReplyInvalid, respondToInteraction } from "./interaction-request.ts";
import { createToolInteractionStream } from "./interaction-stream.ts";
import type { HostedResult } from "@sweatpan.ts/hosting";

type Journal<R, Y> = OwnedJournal<R, CapabilityRequest, unknown, string, unknown, Y>;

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
  const runSession = createToolRunner(runtime, { ...options, matches: options.storage.matches });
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
            return yield* respondToInteraction(
              runtime,
              contract,
              reply,
              child?.journal.responses ?? journal.resources,
            );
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
            context: item.context,
            blocking: item.blocking,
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
        if (resolveOptions !== undefined && Object.hasOwn(resolveOptions, "input")) {
          const value = resolveOptions.input;
          const parsed = yield* runtime.fromPromise(async () =>
            normalizeInput(tool.context, value),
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
        yield* api.operations.resolve(tool, execution, { input });
        return yield* api.operations.run(tool, execution);
      }),
    run: function* <T extends InvocationProgram>(tool: T, execution: string) {
      // Close the run's storage before projecting: child-wait discovery opens its own.
      const result = yield* runtime.composition.scoped(function* () {
        // Reject conflicting declared child tool IDs before running configure or acquiring a Guest.
        collectInvocationTools(tool);
        const journal = yield* openAdmitted<ToolResult<T>>(tool, execution);
        // InvocationProgram hides the callable signature for heterogeneous inventories.
        // The verified root binds this declaration's schema and terminal type together.
        const definition = tool as T &
          ToolProgram<T["context"], T["capabilities"], T["elicits"], ToolResult<T>>;
        return yield* runSession(definition, { journal });
      });
      return yield* projectStep(api.operations, tool, execution, result);
    },
    read: <T extends InvocationProgram>(tool: T, execution: string) =>
      runtime.composition.scoped(function* () {
        const opened = yield* openJournal<ToolResult<T>>(tool, execution);
        if (!opened) {
          return undefined;
        }
        const {
          history: _history,
          interaction: _interaction,
          publications: _publications,
          ...snapshot
        } = opened.stored;
        const interactionHistory = Object.keys(tool.elicits).length
          ? interactionRecords(yield* readToolEvents(opened.journal, opened.stored, tool))
          : [];
        if (
          snapshot.status === "running" &&
          snapshot.pending &&
          "resource" in snapshot.pending.request
        ) {
          const { effect, input } = snapshot.pending.request;
          snapshot.pending = { ...snapshot.pending, request: { effect, input } };
        }
        if (snapshot.cancellation && "resource" in snapshot.cancellation.request) {
          const { effect, input } = snapshot.cancellation.request;
          snapshot.cancellation = { ...snapshot.cancellation, request: { effect, input } };
        }
        if (snapshot.status === "running" && snapshot.children) {
          return {
            ...snapshot,
            children: snapshot.children.map(({ binding: _binding, ...link }) => link),
            interactionHistory,
          };
        }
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
    driveOptions?: InvocationResolveOptions<ToolInput<T>>,
  ): Operation<InvocationDriver<ToolResult<T>, Y>, Y> =>
    createInvocationDriver(runtime, api.operations, tool, execution, driveOptions);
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
  if (result.state === "completed") {
    return { done: true, state: "completed", value: result.value };
  }
  if (result.state === "cancelled") {
    const base = { done: true as const, state: "cancelled" as const, reason: result.reason };
    return result.failure === undefined ? base : { ...base, failure: result.failure };
  }
  if (result.state === "waiting") {
    // A deferred may be one of several published occurrences. A concurrent
    // resolution can retire the blocking item before projection.
    const [first, ...rest] = yield* host.interactions(tool, execution);
    if (first && [first, ...rest].some((item) => item.blocking)) {
      return { done: false, state: "waiting", interactions: [first, ...rest] };
    }
    return {
      done: false,
      state: "stopped",
      stop: { state: "yielded", reason: "accepted-pending" },
      interactions: first ? [first, ...rest] : [],
    };
  }
  const interactions =
    result.state === "child" || result.state === "yielded" || Object.keys(tool.elicits).length
      ? yield* host.interactions(tool, execution)
      : [];
  if (
    result.state === "child" &&
    result.reason === "waiting" &&
    interactions.some((item) => item.blocking)
  ) {
    return {
      done: false,
      state: "waiting",
      stop: { state: "child", childId: result.childId, reason: "waiting" },
      interactions: [interactions[0]!, ...interactions.slice(1)],
    };
  }
  return { done: false, state: "stopped", stop: result, interactions };
}
