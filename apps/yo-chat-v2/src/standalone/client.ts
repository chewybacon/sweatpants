import type {
  StandaloneClientOptions,
  StandaloneSnapshot,
  StandaloneInteraction,
} from "./contracts.ts";
import type { ToolInteractionView, ToolPart } from "@sweatpan.ts/chat-client";
import { createChatClient } from "@sweatpan.ts/chat-client/view";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { EffectDefinition } from "@sweatpan.ts/core";
import type { ToolContract } from "@sweatpan.ts/tools/contract";
import { parseStandaloneAnswer, parseStandaloneView } from "./protocol.ts";
import type { StandaloneAnswer, StandaloneView, StandaloneWait } from "./contracts.ts";

type Retained = {
  version: "tool-client/1";
  program: string;
  execution: string;
  input: unknown;
  pending?: StandaloneAnswer;
  pendingSequence?: number;
};
/** The wait this root contract can present; owned child waits need their own contracts. */
function rootWait(view: StandaloneView | undefined): StandaloneWait | undefined {
  if (view?.status !== "waiting") {
    return undefined;
  }
  return view.waiting.find(
    (wait) => wait.target.execution === view.execution && wait.target.program === view.program,
  );
}
/** Application-owned retained command policy composed with the shared observation client.
 * This standalone example has no polling or automatic mutation on reconnect. */
export function createStandaloneClient<
  S extends StandardSchemaV1,
  D extends Record<string, EffectDefinition>,
  L extends Record<string, EffectDefinition>,
  R,
>(contract: ToolContract<S, D, L, R> & { readonly elicits: L }, options: StandaloneClientOptions) {
  const send = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const key = options.storageKey ?? `tool-client/1:${options.endpoint}:${contract.id}`;
  let saved: Retained | undefined;
  let storage: ReturnType<NonNullable<StandaloneClientOptions["storage"]>> | undefined;
  let connected = false;
  let active: AbortController | undefined;
  let sendingAnswer: AbortSignal | undefined;
  let snapshot: StandaloneSnapshot<R> = Object.freeze({
    loaded: false,
    busy: false,
    pending: false,
  });
  let context: unknown;
  let contexts = new Map<number, unknown>();
  let interactions: readonly ToolInteractionView[] = Object.freeze([]);
  const listeners = new Set<() => void>();
  function createObservation() {
    const source = createChatClient<
      StandaloneView<R> | undefined,
      "POST" | "PUT",
      StandaloneView<R> | undefined
    >({
      transport: {
        observe: () => request("GET", active!.signal),
        respond: (method) => request(method, active!.signal),
      },
    });
    source.subscribe(() => {
      const observed = source.getSnapshot();
      if (connected && observed.status === "ready") {
        publish({ view: observed.view });
      }
    });
    return source;
  }
  let observation = createObservation();
  async function advance(method: "POST" | "PUT") {
    const source = observation;
    await source.respond(method);
    // Reading after a command is this example's policy, not implicit client advancement.
    // Capture the receiver so an old request cannot refresh a reconnected owner.
    await source.refresh();
  }
  function publish(next: Partial<StandaloneSnapshot<R>>) {
    snapshot = Object.freeze({ ...snapshot, ...next });
    updateInteractions();
    snapshot = Object.freeze({ ...snapshot, part: toolPart() });
    for (const listener of listeners) {
      listener();
    }
  }
  function remember(next: Retained) {
    const serialized = JSON.stringify(next);
    storage?.setItem(key, serialized);
    saved = JSON.parse(serialized) as Retained;
    publish({ execution: saved.execution, pending: !!saved.pending });
  }
  async function request(method: "GET" | "POST" | "PUT", signal: AbortSignal) {
    if (method !== "PUT") {
      return exchangeRequest(method, signal);
    }
    sendingAnswer = signal;
    publish({});
    try {
      return await exchangeRequest(method, signal);
    } finally {
      if (sendingAnswer === signal) {
        sendingAnswer = undefined;
        publish({});
      }
    }
  }
  async function exchangeRequest(method: "GET" | "POST" | "PUT", signal: AbortSignal) {
    const current = saved!;
    const response = await send(
      `${options.endpoint.replace(/\/$/, "")}/${encodeURIComponent(current.execution)}`,
      {
        method,
        signal,
        headers: { "Content-Type": "application/json" },
        body:
          method === "GET"
            ? undefined
            : JSON.stringify(method === "POST" ? { input: current.input } : current.pending),
      },
    );
    if (method === "GET" && response.status === 404) {
      return;
    }
    if (!response.ok) {
      throw new Error(`Tool request failed (${response.status})`);
    }
    let data: unknown = await response.json();
    if (method === "PUT") {
      if (
        !data ||
        typeof data !== "object" ||
        !("receipt" in data) ||
        typeof data.receipt !== "string" ||
        !data.receipt ||
        !("duplicate" in data) ||
        typeof data.duplicate !== "boolean" ||
        !("view" in data)
      ) {
        throw new Error("Invalid answer receipt");
      }
      data = data.view;
    }
    const view = parseStandaloneView(data);
    if (view.execution !== current.execution || view.program !== contract.id) {
      throw new Error("Tool response belongs to another interaction");
    }
    const decodedQuestions = new Map<number, unknown>();
    for (const question of view.questions) {
      const effect = Object.values(contract.elicits).find(
        (effect) => effect.id === question.effect,
      );
      if (!effect) {
        throw new Error("Undeclared tool interaction");
      }
      const result = await effect.context["~standard"].validate(question.input);
      if (result.issues) {
        throw new Error("Invalid interaction input");
      }
      decodedQuestions.set(question.sequence, result.value);
    }
    const waiting = view.questions.filter((question) => question.state === "waiting");
    const root = rootWait(view);
    if (root && (waiting.length !== 1 || waiting[0]!.effect !== root.effect)) {
      throw new Error("Invalid waiting question history");
    }
    if (signal.aborted) {
      return;
    }
    contexts = decodedQuestions;
    context = waiting.length ? contexts.get(waiting[0]!.sequence) : undefined;
    if (method === "PUT" || view.status === "completed" || view.status === "cancelled") {
      remember({ ...current, pending: undefined, pendingSequence: undefined });
    }
    // Inferred tool results are not a runtime output schema.
    return view as StandaloneView<R>;
  }
  async function perform(work: (signal: AbortSignal) => Promise<void>) {
    if (!connected || active) {
      return;
    }
    const controller = new AbortController();
    active = controller;
    publish({ busy: true, error: undefined });
    try {
      await work(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        publish({ error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (active === controller) {
        active = undefined;
        publish({ busy: false });
      }
    }
  }
  function answer(view: StandaloneView<R>, outcome: StandaloneAnswer["outcome"]) {
    const wait = rootWait(view);
    if (!wait || snapshot.view !== view || !saved || saved.pending) {
      return Promise.resolve();
    }
    const retained = saved;
    return perform(async (signal) => {
      const effect = Object.values(contract.elicits).find((effect) => effect.id === wait.effect)!;
      if (outcome.ok && effect.response) {
        const result = await effect.response["~standard"].validate(outcome.value);
        if (signal.aborted) {
          return;
        }
        if (result.issues) {
          throw new Error("Invalid interaction response");
        }
      }
      remember({
        ...retained,
        pending: { target: wait.target, grant: wait.grant, outcome },
        pendingSequence: view.questions.find((question) => question.state === "waiting")!.sequence,
      });
      await advance("PUT");
    });
  }
  /** Project the root question history onto session-bound interaction views. */
  function updateInteractions() {
    const view = snapshot.view;
    const root = rootWait(view);
    interactions = Object.freeze(
      (view?.questions ?? []).map((question): ToolInteractionView => {
        const current = question.state === "waiting" && !!root;
        const pending =
          saved?.pending &&
          (saved.pendingSequence === question.sequence ||
            (saved.pendingSequence === undefined &&
              current &&
              saved.pending.grant.requestId === root.grant.requestId &&
              saved.pending.grant.resolutionId === root.grant.resolutionId))
            ? saved.pending
            : undefined;
        const canRespond = connected && current && !saved?.pending && !snapshot.busy;
        const delivery = pending
          ? sendingAnswer && !sendingAnswer.aborted
            ? "sending"
            : "unconfirmed"
          : "idle";
        const unconfirmed = delivery === "unconfirmed";
        return Object.freeze({
          id: JSON.stringify([view!.execution, question.sequence]),
          execution: view!.execution,
          program: view!.program,
          effect: question.effect,
          input: contexts.get(question.sequence),
          state:
            question.state === "waiting" || question.state === "blocked"
              ? "waiting"
              : question.state,
          delivery,
          canRespond,
          submitted: pending?.outcome,
          outcome: question.state === "replied" ? question.outcome : undefined,
          error:
            question.state === "failed" ? question.error : unconfirmed ? snapshot.error : undefined,
          respond: (value: unknown) =>
            canRespond ? answer(view!, { ok: true, value }) : Promise.resolve(),
          async decline(failure: unknown) {
            if (canRespond) {
              await answer(view!, { ok: false, error: failure });
            }
          },
          retry: unconfirmed ? () => client.retry() : undefined,
          check: unconfirmed ? () => client.refresh() : undefined,
        });
      }),
    );
  }
  /** Fold the observed root execution and its interactions into one renderable tool part. */
  function toolPart(): ToolPart | undefined {
    const view = snapshot.view;
    if (!view) {
      return undefined;
    }
    const state =
      view.status === "completed"
        ? { state: "completed" as const, result: view.value }
        : view.status === "cancelled"
          ? { state: "cancelled" as const }
          : { state: "running" as const };
    return Object.freeze({
      type: "tool" as const,
      id: view.execution,
      // Admitted parts match their UI by durable program; the name is display-only here.
      name: view.program,
      program: view.program,
      invocation: { kind: "owned" as const, execution: view.execution },
      parts: interactions.map((interaction) => ({ type: "interaction" as const, interaction })),
      phase:
        view.status === "waiting"
          ? ("awaiting-input" as const)
          : view.status === "running"
            ? ("running" as const)
            : view.status,
      ...state,
    });
  }
  const client = {
    interactions: {
      getSnapshot: () => interactions,
      subscribe(notify: () => void) {
        listeners.add(notify);
        return () => {
          listeners.delete(notify);
        };
      },
    },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    connect() {
      if (connected) {
        return Promise.resolve();
      }
      connected = true;
      observation = createObservation();
      return perform(async () => {
        publish({ loaded: true });
        storage = options.storage?.();
        const raw = storage?.getItem(key);
        if (raw) {
          const value = JSON.parse(raw) as Retained;
          if (
            value.version !== "tool-client/1" ||
            value.program !== contract.id ||
            typeof value.execution !== "string" ||
            !/^[a-zA-Z0-9_-]{1,200}$/.test(value.execution) ||
            !Object.hasOwn(value, "input")
          ) {
            throw new Error("Invalid saved tool interaction");
          }
          saved = {
            ...value,
            pending: value.pending === undefined ? undefined : parseStandaloneAnswer(value.pending),
          };
        }
        publish({ loaded: true, execution: saved?.execution, pending: !!saved?.pending });
        if (saved) {
          await observation.refresh();
        }
      });
    },
    disconnect() {
      connected = false;
      observation.close();
      active?.abort();
      active = undefined;
      publish({ busy: false });
    },
    start(input: StandardSchemaV1.InferInput<S>) {
      return perform(async () => {
        if (
          saved &&
          snapshot.view?.status !== "completed" &&
          snapshot.view?.status !== "cancelled"
        ) {
          throw new Error("Resolve the current interaction before starting another");
        }
        remember({
          version: "tool-client/1",
          program: contract.id,
          execution: crypto.randomUUID(),
          input,
        });
        publish({ view: undefined });
        await advance("POST");
      });
    },
    refresh() {
      return perform(async () => {
        if (saved) {
          await observation.refresh();
        }
      });
    },
    retry() {
      return perform(async () => {
        if (saved) {
          await advance(saved.pending ? "PUT" : "POST");
        }
      });
    },
    interaction<K extends keyof L>(name: K): StandaloneInteraction<L[K]> | undefined {
      const view = snapshot.view;
      const wait = rootWait(view);
      if (!view || !wait || saved?.pending || contract.elicits[name].id !== wait.effect) {
        return undefined;
      }
      return {
        input: context,
        respond: (value: unknown) => answer(view, { ok: true, value }),
      } as StandaloneInteraction<L[K]>;
    },
  };
  return client;
}
