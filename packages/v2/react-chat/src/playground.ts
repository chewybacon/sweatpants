import { createElement, useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  Description,
  Diagnostic,
  Interaction,
  Json,
  Page,
  Profile,
  Snapshot,
} from "@sweatpan.ts/codemode/playground";
import type { ToolUI } from "./contracts.ts";
import { InteractionSlot } from "./interaction-slot.ts";

type Command = { operation: string; body: string };
type View = {
  snapshot?: Snapshot;
  prompts: Interaction[];
  diagnostics: Diagnostic[];
  busy: boolean;
  uncertain?: Command;
};

function createClient(endpoint: string) {
  const key = "playground:" + endpoint;
  const inFlight = key + ":unconfirmed";
  let tag: string | null = null;
  let state: View = { prompts: [], diagnostics: [], busy: false };
  const listeners = new Set<() => void>();
  function publish(change: Partial<View>) {
    state = { ...state, ...change };
    for (const listener of listeners) {
      listener();
    }
  }
  function command(operation: string, data: unknown): Command {
    return { operation, body: JSON.stringify(data) };
  }
  async function post<T>({ operation, body }: Command): Promise<T> {
    const headers = new Headers({ "content-type": "application/json" });
    if (operation === "cancel" || operation === "resume") {
      if (!tag) {
        throw new Rejected({ code: "conflict", message: "Reopen this run before changing it." });
      }
      headers.set("if-match", tag);
    }
    const response = await fetch(endpoint + "/" + operation, {
      method: "POST",
      headers,
      body,
    });
    const result = await response.json();
    if (!response.ok) {
      if (!result.diagnostic || response.status >= 500) {
        throw new Error("Delivery unconfirmed");
      }
      throw new Rejected(result.diagnostic);
    }
    if (["read", "execute", "respond", "resume", "cancel"].includes(operation)) {
      tag = response.headers.get("etag");
    }
    return result;
  }
  async function send(request: Command): Promise<void> {
    if (state.busy || (state.uncertain && request !== state.uncertain)) {
      return;
    }
    const { operation } = request;
    const retain = operation === "respond" || operation === "execute";
    publish({ busy: true, diagnostics: [] });
    let confirmed = false;
    try {
      if (retain) {
        sessionStorage.setItem(inFlight, JSON.stringify(request));
      }
      const result = await post<Snapshot | { snapshot: Snapshot }>(request);
      const snapshot = "snapshot" in result ? result.snapshot : result;
      confirmed = true;
      publish({
        snapshot,
        uncertain: undefined,
        prompts: [],
        diagnostics:
          "diagnostic" in snapshot
            ? [snapshot.diagnostic]
            : snapshot.state === "cancelled" && snapshot.failure
              ? [snapshot.failure]
              : [],
      });
      sessionStorage.setItem(key, snapshot.runId);
      if (retain) {
        sessionStorage.removeItem(inFlight);
      }
      if (snapshot.actions.includes("respond")) {
        const prompts = await post<Interaction[]>(
          command("interactions", { runId: snapshot.runId }),
        );
        publish({ prompts });
      }
    } catch (error) {
      if (error instanceof Rejected) {
        if (retain) {
          sessionStorage.removeItem(inFlight);
        }
        publish({ diagnostics: [error.diagnostic], uncertain: undefined });
      } else {
        const uncertain = retain && !confirmed ? request : undefined;
        publish({
          uncertain,
          diagnostics: [
            {
              code: "network",
              message: uncertain
                ? "Delivery unconfirmed. Retry the same command."
                : "Reconnect to read the latest run.",
            },
          ],
        });
      }
    } finally {
      publish({ busy: false });
    }
  }
  async function inspectUnconfirmedReply(runId: string) {
    // Refresh the inspector, not the reply address. Even if the server has
    // already moved on, only the saved command may resolve the uncertainty.
    publish({ busy: true });
    try {
      const snapshot = await post<Snapshot>(command("read", { runId }));
      publish({ snapshot });
    } catch {
      // A failed read says nothing about whether the reply was accepted.
    } finally {
      publish({ busy: false });
    }
  }
  function reopen(runId: string) {
    return send(command("read", { runId }));
  }
  return {
    read: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reconnect() {
      if (state.busy) {
        return;
      }
      const saved = sessionStorage.getItem(inFlight);
      if (saved) {
        const pending = JSON.parse(saved);
        if (
          (pending.operation === "execute" || pending.operation === "respond") &&
          typeof pending.body === "string"
        ) {
          publish({
            uncertain: pending,
            diagnostics: [
              { code: "network", message: "Delivery unconfirmed. Retry the same command." },
            ],
          });
          if (pending.operation === "respond") {
            const { runId } = JSON.parse(pending.body);
            if (typeof runId === "string") {
              void inspectUnconfirmedReply(runId);
            }
          }
          return;
        }
      }
      const runId = sessionStorage.getItem(key);
      if (runId) {
        void reopen(runId);
      }
    },
    reply({ target, grant }: Interaction, runId: string, outcome: unknown) {
      return send(command("respond", { runId, target, grant, outcome }));
    },
    api: {
      execute: ({ source, input }: { source: string; input?: Json }) =>
        send(command("execute", { source, input, commandId: crypto.randomUUID() })),
      reopen,
      resume: () => send(command("resume", { runId: state.snapshot?.runId })),
      cancel: (reason: string) => send(command("cancel", { runId: state.snapshot?.runId, reason })),
      retry: async () => {
        if (state.uncertain) {
          await send(state.uncertain);
        }
      },
      profile: () => post<Profile>(command("profile", {})),
      discover: (query: { query: string; cursor?: string }) =>
        post<Page>(command("discover", query)),
      describe: (query: { names: string[] }) => post<Description>(command("describe", query)),
    },
  };
}

class Rejected extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.message);
  }
}

/** One command owner per endpoint. Reconnection reads only. A lost response
 * retains the exact serialized request, never a pointer to the next wait. */
export function usePlayground({ endpoint, tools }: { endpoint: string; tools: readonly ToolUI[] }) {
  const client = useMemo(() => createClient(endpoint), [endpoint]);
  const state = useSyncExternalStore(client.subscribe, client.read, client.read);
  useEffect(() => client.reconnect(), [client]);
  const { snapshot, busy, uncertain, diagnostics } = state;
  const interactions = state.prompts.map((prompt) => {
    const { execution, program } = prompt.target;
    const id = prompt.grant.requestId;
    const send = (outcome: unknown) => client.reply(prompt, snapshot!.runId, outcome);
    return createElement(InteractionSlot, {
      key: id,
      tool: tools.find((tool) => tool.program === program),
      interaction: {
        id,
        execution,
        program,
        effect: prompt.request.effect,
        input: prompt.request.input,
        state: "waiting",
        delivery: "idle",
        canRespond: !busy && !uncertain,
        respond: (value) => send({ ok: true, value }),
        decline: (error) => send({ ok: false, error: error ?? null }),
      },
      fallback: () => "No available view for " + prompt.key,
      onError: () => {},
    });
  });
  return { ...client.api, busy, canRetry: !!uncertain, snapshot, diagnostics, interactions };
}
