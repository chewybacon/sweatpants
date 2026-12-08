import {
  chatView,
  chatCommand,
  iterateChatPartQuestions,
  decodeNativeChatEvent,
  type ChatView,
  type ChatCommand,
  type ChatQuestionView,
  type ChatToolChildView,
  type ChatToolPartView,
  type ChatTurnPartView,
} from "@sweatpan.ts/chat/wire";
import type { Outcome } from "@standard-durability/core";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams/client";
import type {
  AssistantPart,
  ChatMessage,
  ChatPhase,
  ChatRecoveryAction,
  HttpChatClient,
  HttpChatClientConfig,
  HttpChatEnvironment,
  HttpChatState,
  Messages,
  ToolChild,
  ToolPart,
  ToolPresentationQuestion,
} from "./contracts.ts";
import { defaultHttpChatEnvironment } from "./http-environment.ts";
import { shareEqualValue } from "./structural-sharing.ts";

type Retained = { thread: string; title: string; body?: string; pendingQuestion?: string };
type QuestionCommand = Extract<ChatCommand, { readonly type: "answer" | "decline" }>;

function isQuestionCommand(command: ChatCommand | undefined): command is QuestionCommand {
  return command?.type === "answer" || command?.type === "decline";
}

function submittedOutcome(command: QuestionCommand): ToolPresentationQuestion["submitted"] {
  return command.type === "answer"
    ? { ok: true, value: command.value }
    : { ok: false, error: command.error };
}

function acceptedOutcome(question: ChatQuestionView): ToolPresentationQuestion["outcome"] {
  if (question.state === "answered") {
    return { ok: true, value: question.value };
  }
  if (question.state === "declined") {
    return { ok: false, error: question.error };
  }
  return undefined;
}

function presentationState(question: ChatQuestionView): ToolPresentationQuestion["state"] {
  switch (question.state) {
    case "open":
    case "blocked":
      return "pending";
    case "answered":
    case "declined":
      return "answered";
    case "cancelled":
      return "cancelled";
  }
}

/** Create a caller-owned SSE session. Construction performs no I/O. Unconfirmed
 * mutations persist before delivery and require explicit retry, including on reconnect. */
export function createHttpChatClient(
  config: HttpChatClientConfig,
  environment: HttpChatEnvironment = defaultHttpChatEnvironment(),
): HttpChatClient {
  const decodeEvent = config.decodeEvent ?? decodeNativeChatEvent;
  const storageKey = `sweatpants:chat:${encodeURIComponent(config.endpoint)}`;
  let loaded = false;
  let busy = false;
  let view: ChatView | undefined;
  let error: string | undefined;
  let previews: readonly { readonly id: string; readonly text: string }[] = [];
  let presentation: readonly ToolPresentationQuestion[] = [];
  let recordedCache:
    | {
        readonly view: ChatView | undefined;
        readonly body: string | undefined;
        readonly pendingQuestion: string | undefined;
        readonly connected: boolean;
        readonly busy: boolean;
        readonly sendingAnswer: boolean;
        readonly messages: readonly ChatMessage[];
        readonly recordedIds: ReadonlySet<string>;
        readonly presentation: readonly ToolPresentationQuestion[];
        readonly waiting: boolean;
      }
    | undefined;
  let threads: Retained[] = [];
  let saved: Retained | undefined;
  let connected = false;
  let initialized = false;
  let active: AbortController | undefined;
  let sendingAnswer = false;
  // Completed tool results keyed by part ID; equal values keep their previous identity so
  // validated result renderers do not blank or revalidate across unchanged snapshots.
  let sharedResults = new Map<string, unknown>();
  let nextSharedResults = new Map<string, unknown>();
  const listeners = new Set<() => void>();
  // Parse the retained body once per body so submitted values keep a stable identity.
  let parsedPending: { readonly body: string; readonly command: ChatCommand } | undefined;
  const pending = () => {
    if (!saved?.body) {
      return undefined;
    }
    if (parsedPending?.body !== saved.body) {
      parsedPending = { body: saved.body, command: chatCommand.parse(JSON.parse(saved.body)) };
    }
    return parsedPending.command;
  };
  let snapshot: HttpChatState = Object.freeze({
    phase: Object.freeze({ kind: "loading" as const }),
    busy: false,
    view: undefined,
    error: undefined,
    messages: Object.freeze([]),
    canSend: false,
    pending: undefined,
    thinking: false,
    recovery: Object.freeze([]),
    threads: Object.freeze([]),
    current: undefined,
  });

  function persist() {
    if (saved) {
      threads = [...threads.filter((entry) => entry.thread !== saved!.thread), saved];
    }
    environment.storage.setItem(storageKey, JSON.stringify({ current: saved?.thread, threads }));
  }

  function makePresentationQuestion(
    question: ChatQuestionView,
    command: ChatCommand | undefined,
  ): ToolPresentationQuestion {
    const selected =
      isQuestionCommand(command) &&
      command.root === question.root &&
      command.execution === question.execution &&
      saved?.pendingQuestion === question.id
        ? command
        : undefined;
    return Object.freeze({
      id: question.id,
      execution: question.execution,
      program: question.program,
      effect: question.effect,
      input: question.input,
      state: presentationState(question),
      delivery: selected ? (sendingAnswer ? "sending" : "unconfirmed") : "idle",
      canRespond: connected && question.state === "open" && !busy && !command,
      submitted: selected ? submittedOutcome(selected) : undefined,
      outcome: acceptedOutcome(question),
      respond: (value) => answer(question, { ok: true, value }),
      decline: (failure) => answer(question, { ok: false, error: failure }),
    });
  }

  function foldToolPart(
    part: ChatToolPartView,
    questions: ReadonlyMap<ChatQuestionView, ToolPresentationQuestion>,
  ): ToolPart {
    const children: ToolChild[] = part.parts.map((child: ChatToolChildView): ToolChild => {
      if (child.type === "interaction") {
        const bound = questions.get(child.question);
        if (!bound) {
          throw new Error(`Missing session question binding: ${child.question.id}`);
        }
        return Object.freeze({ type: "interaction" as const, question: bound });
      }
      return foldToolPart(child, questions);
    });
    const id =
      part.invocation.kind === "model" ? part.invocation.callId : part.invocation.execution;
    const awaitingInput = children.some(
      (child) => child.type === "interaction" && child.question.state === "pending",
    );
    const phase =
      part.state === "completed"
        ? ("completed" as const)
        : part.state === "cancelled"
          ? ("cancelled" as const)
          : awaitingInput
            ? ("awaiting-input" as const)
            : children.length === 0
              ? ("starting" as const)
              : ("running" as const);
    const base = {
      type: "tool" as const,
      id,
      name: part.name,
      program: part.program,
      invocation: Object.freeze({ ...part.invocation }),
      parts: Object.freeze(children),
      phase,
    };
    if (part.state === "completed") {
      const result = shareEqualValue(sharedResults.get(id), part.result);
      nextSharedResults.set(id, result);
      return Object.freeze({ ...base, state: "completed" as const, result });
    }
    if (part.state === "pending") {
      return Object.freeze({ ...base, state: "pending" as const });
    }
    if (part.state === "cancelled") {
      return Object.freeze({ ...base, state: "cancelled" as const });
    }
    return Object.freeze({ ...base, state: "running" as const });
  }

  function foldAssistantPart(
    part: ChatTurnPartView,
    questions: ReadonlyMap<ChatQuestionView, ToolPresentationQuestion>,
  ): AssistantPart {
    if (part.type === "text") {
      return Object.freeze({ type: "text" as const, text: part.text });
    }
    return foldToolPart(part, questions);
  }

  function publish(next: {
    loaded?: boolean;
    busy?: boolean;
    view?: ChatView | undefined;
    error?: string | undefined;
    previews?: readonly { readonly id: string; readonly text: string }[];
  }) {
    if (next.loaded !== undefined) {
      loaded = next.loaded;
    }
    if (next.busy !== undefined) {
      busy = next.busy;
    }
    if ("view" in next) {
      view = next.view;
    }
    if ("error" in next) {
      error = next.error;
    }
    if (next.previews !== undefined) {
      previews = next.previews;
    }
    const command = pending();
    const turns = view?.turns ?? [];
    if (
      !recordedCache ||
      recordedCache.view !== view ||
      recordedCache.body !== saved?.body ||
      recordedCache.pendingQuestion !== saved?.pendingQuestion ||
      recordedCache.connected !== connected ||
      recordedCache.busy !== busy ||
      recordedCache.sendingAnswer !== sendingAnswer
    ) {
      const boundByWire = new Map<ChatQuestionView, ToolPresentationQuestion>();
      const allQuestions: ToolPresentationQuestion[] = [];
      let waiting = false;
      for (const turn of turns) {
        for (const message of turn.messages) {
          for (const question of iterateChatPartQuestions(message.parts)) {
            const bound = makePresentationQuestion(question, command);
            boundByWire.set(question, bound);
            allQuestions.push(bound);
            if (question.state === "open") {
              waiting = true;
            }
          }
        }
      }
      const recordedMessages: ChatMessage[] = [];
      const recordedIds = new Set<string>();
      nextSharedResults = new Map();
      for (const turn of turns) {
        recordedMessages.push(
          Object.freeze({
            id: turn.command,
            role: "user" as const,
            parts: Object.freeze([Object.freeze({ type: "text" as const, text: turn.prompt })]),
          }),
        );
        for (const message of turn.messages) {
          recordedIds.add(message.id);
          recordedMessages.push(
            Object.freeze({
              id: message.id,
              role: "assistant" as const,
              parts: Object.freeze(
                message.parts.map((part) => foldAssistantPart(part, boundByWire)),
              ),
            }),
          );
        }
      }
      sharedResults = nextSharedResults;
      if (
        command?.type === "message" &&
        !turns.some((turn) => turn.command === command.command) &&
        (!view || view.latest === command.after)
      ) {
        recordedMessages.push(
          Object.freeze({
            id: command.command,
            role: "user" as const,
            parts: Object.freeze([Object.freeze({ type: "text" as const, text: command.prompt })]),
          }),
        );
      }
      recordedCache = {
        view,
        body: saved?.body,
        pendingQuestion: saved?.pendingQuestion,
        connected,
        busy,
        sendingAnswer,
        messages: Object.freeze(recordedMessages),
        recordedIds,
        presentation: Object.freeze(allQuestions),
        waiting,
      };
    }
    presentation = recordedCache.presentation;
    const activePreviews = busy
      ? previews.filter((preview) => !recordedCache!.recordedIds.has(preview.id))
      : [];
    const messages: Messages = activePreviews.length
      ? Object.freeze([
          ...recordedCache.messages,
          ...activePreviews.map((preview) =>
            Object.freeze({
              id: preview.id,
              role: "assistant" as const,
              parts: Object.freeze([Object.freeze({ type: "text" as const, text: preview.text })]),
            }),
          ),
        ])
      : recordedCache.messages;
    const last = turns.at(-1);
    const running = last?.status === "running";
    const canSend =
      connected && !!view && loaded && !busy && !command && (!last || last.status === "completed");
    const canContinue = running && !recordedCache.waiting && !command;
    const phase: ChatPhase = !loaded
      ? Object.freeze({ kind: "loading" as const })
      : command
        ? Object.freeze({ kind: "uncertain" as const, pending: command })
        : busy
          ? Object.freeze({ kind: "busy" as const })
          : recordedCache.waiting
            ? Object.freeze({ kind: "awaiting-input" as const })
            : running
              ? Object.freeze({ kind: "running" as const, canContinue })
              : Object.freeze({ kind: "idle" as const });
    const thinking = busy && messages.at(-1)?.role !== "assistant";
    const recovery: ChatRecoveryAction[] = [];
    if (command) {
      recovery.push(
        Object.freeze({
          kind: "retry" as const,
          label: "Retry same command",
          disabled: busy,
          run: retryAction,
        }),
      );
    }
    if (canContinue) {
      recovery.push(
        Object.freeze({
          kind: "continue" as const,
          label: "Continue conversation",
          disabled: busy,
          run: resumeAction,
        }),
      );
    }
    if (error) {
      recovery.push(
        Object.freeze({
          kind: "refresh" as const,
          label: "Check status",
          disabled: busy,
          run: refreshAction,
        }),
      );
    }
    snapshot = Object.freeze({
      phase,
      busy,
      view,
      error,
      messages,
      canSend,
      thinking,
      recovery: Object.freeze(recovery),
      current: saved?.thread,
      pending: command,
      threads: Object.freeze(threads.map(({ thread, title }) => Object.freeze({ thread, title }))),
    });
    for (const listener of listeners) {
      listener();
    }
  }

  async function decodeQuestions(nextView: ChatView) {
    for (const turn of nextView.turns) {
      for (const message of turn.messages) {
        for (const question of iterateChatPartQuestions(message.parts)) {
          const tool = config.tools.find((entry) => entry.id === question.program);
          const declaration =
            tool && Object.values(tool.elicits).find((entry) => entry.id === question.effect);
          if (!declaration) {
            // Unregistered or retired contracts keep their raw wire input so the rest of the
            // thread still renders and UI layers can show their own fallback.
            continue;
          }
          const result = await declaration.context["~standard"].validate(question.input);
          if (result.issues) {
            throw new Error(`Invalid question input: ${question.id}`);
          }
          (question as { input: unknown }).input = result.value;
        }
      }
    }
  }

  async function exchange(body?: string) {
    if (!connected || active || !saved) {
      return;
    }
    const thread = saved.thread;
    const controller = new AbortController();
    active = controller;
    const current = () => connected && active === controller && !controller.signal.aborted;
    sendingAnswer = body !== undefined && isQuestionCommand(pending());
    publish({ busy: true, error: undefined, previews: [] });
    try {
      if (body) {
        persist();
      }
      const response = await environment.fetch(`${config.endpoint}/${encodeURIComponent(thread)}`, {
        method: body ? "POST" : "GET",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body,
      });
      if (!current()) {
        await response.body?.cancel();
        return;
      }
      if (!response.ok) {
        throw new Error(`Chat request failed (${response.status})`);
      }
      let observed: ChatView | undefined;
      let finished = false;
      const live = new Map<string, string>();
      await readDurableStreamResponse(
        response,
        async (item) => {
          if (!current()) {
            return;
          }
          for (const update of decodeEvent(item)) {
            switch (update.type) {
              case "error":
                throw new Error(update.message);
              case "text-delta": {
                live.set(update.messageId, (live.get(update.messageId) ?? "") + update.delta);
                publish({
                  previews: Array.from(live, ([id, text]) => ({ id, text })),
                });
                break;
              }
              case "view": {
                const nextView = chatView.parse(update.value);
                if (nextView.thread !== thread) {
                  throw new Error("Wrong conversation response");
                }
                await decodeQuestions(nextView);
                if (!current()) {
                  return;
                }
                observed = nextView;
                for (const turn of nextView.turns) {
                  for (const message of turn.messages) {
                    live.delete(message.id);
                  }
                }
                publish({
                  view: nextView,
                  previews: Array.from(live, ([id, text]) => ({ id, text })),
                });
                break;
              }
              case "confirmed":
                if (update.thread !== thread) {
                  throw new Error("Wrong conversation confirmation");
                }
                finished = true;
                break;
            }
          }
        },
        controller.signal,
      );
      if (!current()) {
        return;
      }
      if (!finished || !observed) {
        throw new Error("Confirmation was lost. Retry the same command.");
      }
      if (body) {
        const retained = saved;
        saved = { ...retained, body: undefined, pendingQuestion: undefined };
        try {
          persist();
        } catch (err) {
          saved = retained;
          throw err;
        }
      }
      publish({ view: observed, previews: [] });
    } catch (err) {
      if (current()) {
        publish({
          error: err instanceof Error ? err.message : "Chat request failed",
          previews: [],
        });
      }
    } finally {
      if (active === controller) {
        active = undefined;
        sendingAnswer = false;
        publish({ busy: false, previews: [] });
      }
    }
  }

  function issue(command: ChatCommand, pendingQuestion?: string) {
    if (!connected || !saved || active || saved.body) {
      return Promise.resolve();
    }
    const body = JSON.stringify(chatCommand.parse(command));
    saved = { ...saved, body, pendingQuestion };
    return exchange(body);
  }

  async function answer(question: ChatQuestionView, outcome: Outcome<unknown, unknown>) {
    if (
      question.state !== "open" ||
      !(view?.turns ?? []).some((turn) =>
        turn.messages.some((message) =>
          [...iterateChatPartQuestions(message.parts)].includes(question),
        ),
      ) ||
      !presentation.some(
        (entry) =>
          entry.id === question.id && entry.execution === question.execution && entry.canRespond,
      )
    ) {
      return;
    }
    const target = { root: question.root, execution: question.execution, grant: question.grant };
    await issue(
      outcome.ok
        ? { type: "answer", ...target, value: outcome.value }
        : { type: "decline", ...target, error: outcome.error },
      question.id,
    );
  }

  const subscribe = (notify: () => void) => {
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
    };
  };

  const retryAction = () => (saved?.body ? exchange(saved.body) : Promise.resolve());
  const refreshAction = () => exchange();
  const resumeAction = () =>
    view?.latest ? issue({ type: "continue", root: view.latest }) : Promise.resolve();

  async function select(thread?: string) {
    if (!connected || active) {
      return;
    }
    const selected =
      thread === undefined
        ? { thread: crypto.randomUUID(), title: "New conversation" }
        : threads.find((entry) => entry.thread === thread);
    if (!selected) {
      return;
    }
    saved = selected;
    persist();
    publish({ view: undefined, error: undefined, previews: [] });
    await exchange();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe,
    presentation: { getSnapshot: () => presentation, subscribe },
    async connect() {
      if (connected) {
        return;
      }
      connected = true;
      try {
        if (!initialized) {
          const raw = environment.storage.getItem(storageKey);
          if (raw) {
            const decoded = JSON.parse(raw);
            if (!Array.isArray(decoded.threads)) {
              throw new Error("Invalid saved conversations");
            }
            threads = decoded.threads.map((entry: Retained | null) => {
              if (
                typeof entry !== "object" ||
                entry === null ||
                typeof entry.thread !== "string" ||
                !/^[a-zA-Z0-9_-]{1,200}$/.test(entry.thread) ||
                typeof entry.title !== "string"
              ) {
                throw new Error("Invalid saved conversation");
              }
              if (entry.body !== undefined) {
                if (typeof entry.body !== "string") {
                  throw new Error("Invalid saved command");
                }
                chatCommand.parse(JSON.parse(entry.body));
              }
              if (
                entry.pendingQuestion !== undefined &&
                typeof entry.pendingQuestion !== "string"
              ) {
                throw new Error("Invalid saved question");
              }
              return {
                thread: entry.thread,
                title: entry.title,
                body: entry.body,
                pendingQuestion: entry.pendingQuestion,
              };
            });
            saved = threads.find((entry) => entry.thread === decoded.current);
          }
          if (!saved) {
            saved = { thread: crypto.randomUUID(), title: "New conversation" };
            persist();
          }
          initialized = true;
        }
        publish({ loaded: true });
        await exchange();
      } catch (err) {
        publish({ loaded: true, error: String(err) });
      }
    },
    disconnect() {
      connected = false;
      active?.abort();
      active = undefined;
      sendingAnswer = false;
      publish({ busy: false, previews: [] });
    },
    newThread: () => select(),
    switchThread: (thread: string) => select(thread),
    async submit(prompt: string) {
      if (!connected || !saved || !view || busy || saved.body || !prompt.trim()) {
        return;
      }
      const last = view.turns.at(-1);
      if (last && last.status !== "completed") {
        return;
      }
      const command = chatCommand.parse({
        type: "message",
        command: crypto.randomUUID(),
        prompt,
        after: view.latest,
      });
      if (saved.title === "New conversation") {
        saved = { ...saved, title: prompt.trim().slice(0, 45) };
      }
      await issue(command);
    },
    retry: retryAction,
    refresh: refreshAction,
    resume: resumeAction,
  };
}
