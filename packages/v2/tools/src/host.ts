import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Api, Operation } from "@standard-durability/core";
import type { CapabilityRequest, EffectDefinition } from "@sweatpan.ts/core";
import type { OwnedJournal } from "@sweatpan.ts/durable";
import type { Runtime } from "@sweatpan.ts/runtime";
import type {
  ToolDefinition,
  ToolHostMethods,
  ToolHostOptions,
  ToolHostSnapshot,
  ToolQuestionRecord,
  ToolSession,
} from "./contracts.ts";
import { createToolSession } from "./session.ts";

type Journal<R, Y> = OwnedJournal<R, CapabilityRequest, unknown, string, unknown, Y>;
type Stored<R, Y> = ReturnType<Journal<R, Y>["read"]> extends Operation<infer T, Y> ? T : never;

/** One configured host for direct tool invocation. Each command opens storage in an
 * inherited child scope and verifies execution/program identity before any work. */
export function createToolHost<Y>(
  runtime: Runtime<Y>,
  options: ToolHostOptions<Y>,
): Api<ToolHostMethods<Y>, Y> {
  function* open<R>(tool: { readonly id: string }, execution: string) {
    // Program identity is checked below; it pins the stored result type.
    const journal = (yield* options.storage.open(execution, tool.id)) as Journal<R, Y>;
    const stored = yield* journal.read();
    if (journal.id !== execution || stored.program !== tool.id) {
      throw new Error("Tool host journal does not match execution");
    }
    return { journal, stored };
  }
  function command<
    S extends StandardSchemaV1,
    D extends Record<string, EffectDefinition>,
    L extends Record<string, EffectDefinition>,
    R,
    T,
  >(
    tool: ToolDefinition<S, D, L, R>,
    execution: string,
    work: (
      session: ToolSession<StandardSchemaV1.InferInput<S>, StandardSchemaV1.InferOutput<S>, R, Y>,
    ) => Operation<T, Y>,
  ) {
    return runtime.composition.scoped(function* () {
      const { journal } = yield* open<R>(tool, execution);
      const session = createToolSession(runtime, tool, {
        ...options,
        journal,
        matches: options.storage.matches,
      });
      return yield* work(session);
    });
  }
  return runtime.composition.createApi<ToolHostMethods<Y>>(options.name, {
    invoke: (tool, execution, input) => command(tool, execution, (session) => session.start(input)),
    run: (tool, execution) => command(tool, execution, (session) => session.run()),
    answer: (tool, execution, grant, outcome) =>
      command(tool, execution, (session) => session.answer(grant, outcome)),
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
        const { stored } = yield* open<R>(tool, execution);
        const { history: _history, ...snapshot } = stored;
        const questions = yield* readQuestions(tool, stored);
        return { ...snapshot, questions } satisfies ToolHostSnapshot<R>;
      }),
  });
}

/** Project declared elicitations from accepted history while the connection is open. */
function* readQuestions<R, Y>(
  tool: { readonly elicits: Record<string, EffectDefinition> },
  stored: Stored<R, Y>,
): Operation<ToolQuestionRecord[], Y> {
  const declared = new Set(Object.values(tool.elicits).map((effect) => effect.id));
  const questions: ToolQuestionRecord[] = [];
  const { history } = stored;
  for (let offset = 0; offset < history.end.position; ) {
    const page = yield* history.read(offset, 128);
    if (!page.length) {
      throw new Error("Incomplete tool question history");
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
        questions.push({ ...base, state: "failed", error: entry.outcome.error });
        continue;
      }
      const value = entry.outcome.value;
      if (value && typeof value === "object" && "ok" in value) {
        if (value.ok === true && "value" in value) {
          questions.push({ ...base, state: "answered", outcome: { ok: true, value: value.value } });
          continue;
        }
        if (value.ok === false && "error" in value) {
          questions.push({
            ...base,
            state: "answered",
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
    questions.push({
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
    !questions.some((question) => question.sequence === stored.cancellation!.position)
  ) {
    questions.push({
      sequence: stored.cancellation.position,
      ...stored.cancellation.request,
      state: "cancelled",
    });
  }
  return questions;
}
