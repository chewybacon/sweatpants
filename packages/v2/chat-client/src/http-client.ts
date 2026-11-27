import {
  chatView,
  chatCommand,
  type ChatView,
  type ChatCommand,
  type ChatQuestionView,
} from "@sweatpan.ts/protocols";
import type {
  HttpChatClient,
  HttpChatClientConfig,
  HttpChatEnvironment,
  HttpChatState,
  ToolPresentationQuestion,
} from "./contracts.ts";
import { decodeAgUiChatEvent } from "./ag-ui-decoder.ts";
import { defaultHttpChatEnvironment } from "./http-environment.ts";

type Retained = { thread: string; title: string; body?: string; pendingQuestion?: string };

/** Create a caller-owned SSE session. Construction performs no I/O. Unconfirmed
 * mutations persist before delivery and require explicit retry, including on reconnect. */
export function createHttpChatClient(
  config: HttpChatClientConfig,
  environment: HttpChatEnvironment = defaultHttpChatEnvironment(),
): HttpChatClient {
  const decodeEvent = config.decodeEvent ?? decodeAgUiChatEvent;
  const storageKey = `sweatpants:chat:${encodeURIComponent(config.endpoint)}`;
  let snapshot: HttpChatState = {
    loaded: false,
    busy: false,
    text: "",
    threads: [],
    current: undefined,
    pending: undefined,
    view: undefined,
    error: undefined,
  };
  let presentation: readonly ToolPresentationQuestion[] = [];
  let threads: Retained[] = [];
  let saved: Retained | undefined;
  let connected = false;
  let initialized = false;
  let active: AbortController | undefined;
  let sendingAnswer = false;
  const listeners = new Set<() => void>();
  const pending = () => (saved?.body ? chatCommand.parse(JSON.parse(saved.body)) : undefined);
  function persist() {
    if (saved) {
      threads = [...threads.filter((entry) => entry.thread !== saved!.thread), saved];
    }
    environment.storage.setItem(storageKey, JSON.stringify({ current: saved?.thread, threads }));
  }
  function publish(next: Partial<HttpChatState>) {
    const command = pending();
    snapshot = Object.freeze({
      ...snapshot,
      ...next,
      current: saved?.thread,
      pending: command,
      threads: threads.map(({ thread, title }) => ({ thread, title })),
    });
    presentation = Object.freeze(
      (snapshot.view?.turns ?? [])
        .flatMap((turn) =>
          turn.parts.flatMap((part) => (part.type === "tool" ? part.questions : [])),
        )
        .map((question): ToolPresentationQuestion => {
          const selected =
            command?.type === "answer" &&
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
            state:
              question.state === "open" || question.state === "blocked"
                ? "pending"
                : question.state,
            delivery: selected ? (sendingAnswer ? "sending" : "unconfirmed") : "idle",
            canRespond: connected && question.state === "open" && !snapshot.busy && !command,
            submitted: selected ? { ok: true, value: selected.value } : undefined,
            outcome:
              question.state === "answered" ? { ok: true, value: question.value } : undefined,
            respond: (value) => answer(question, value),
          });
        }),
    );
    for (const listener of listeners) {
      listener();
    }
  }
  async function decodeQuestions(view: ChatView) {
    for (const turn of view.turns) {
      for (const part of turn.parts) {
        if (part.type !== "tool") {
          continue;
        }
        for (const question of part.questions) {
          const tool = config.tools.find((entry) => entry.id === question.program);
          const declaration =
            tool && Object.values(tool.elicits).find((entry) => entry.id === question.effect);
          if (!declaration) {
            throw new Error(`Unknown question contract: ${question.program}/${question.effect}`);
          }
          const result = await declaration.context["~standard"].validate(question.input);
          if (result.issues) {
            throw new Error(`Invalid question input: ${question.id}`);
          }
          question.input = result.value;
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
    sendingAnswer = body !== undefined && pending()?.type === "answer";
    publish({ busy: true, error: undefined, text: "" });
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
      if (!response.ok || !response.body) {
        throw new Error(`Chat request failed (${response.status})`);
      }
      const reader = response.body.getReader();
      const abort = () => {
        void reader.cancel().catch(() => {});
      };
      controller.signal.addEventListener("abort", abort, { once: true });
      const decoder = new TextDecoder();
      let buffer = "";
      let observed: ChatView | undefined;
      let finished = false;
      try {
        while (true) {
          const item = await reader.read();
          if (!current()) {
            return;
          }
          buffer += decoder.decode(item.value, { stream: !item.done });
          let boundary: RegExpExecArray | null;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            const data = frame
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).replace(/^ /, ""))
              .join("\n");
            if (!data) {
              continue;
            }
            for (const update of decodeEvent(JSON.parse(data))) {
              switch (update.type) {
                case "error":
                  throw new Error(update.message);
                case "text-start":
                  publish({ text: "" });
                  break;
                case "text-delta":
                  publish({ text: snapshot.text + update.delta });
                  break;
                case "view":
                  observed = chatView.parse(update.value);
                  if (observed.thread !== thread) {
                    throw new Error("Wrong conversation response");
                  }
                  await decodeQuestions(observed);
                  if (!current()) {
                    return;
                  }
                  break;
                case "confirmed":
                  if (update.thread !== thread) {
                    throw new Error("Wrong conversation confirmation");
                  }
                  finished = true;
                  break;
              }
            }
          }
          if (item.done) {
            break;
          }
        }
      } finally {
        controller.signal.removeEventListener("abort", abort);
        try {
          await reader.cancel();
        } finally {
          reader.releaseLock();
        }
      }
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
        } catch (error) {
          saved = retained;
          throw error;
        }
      }
      publish({ view: observed, text: "" });
    } catch (error) {
      if (current()) {
        publish({ error: error instanceof Error ? error.message : "Chat request failed" });
      }
    } finally {
      if (active === controller) {
        active = undefined;
        sendingAnswer = false;
        publish({ busy: false });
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
  async function answer(question: ChatQuestionView, value: unknown) {
    if (
      question.state !== "open" ||
      !snapshot.view?.turns.some((turn) =>
        turn.parts.some((part) => part.type === "tool" && part.questions.includes(question)),
      ) ||
      !presentation.some(
        (entry) =>
          entry.id === question.id && entry.execution === question.execution && entry.canRespond,
      )
    ) {
      return;
    }
    await issue(
      {
        type: "answer",
        root: question.root,
        execution: question.execution,
        grant: question.grant,
        value,
      },
      question.id,
    );
  }
  const subscribe = (notify: () => void) => {
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
    };
  };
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
      } catch (error) {
        publish({ loaded: true, error: String(error) });
      }
    },
    disconnect() {
      connected = false;
      active?.abort();
      active = undefined;
      sendingAnswer = false;
      publish({ busy: false });
    },
    async select(thread?: string) {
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
      publish({ view: undefined, error: undefined, text: "" });
      await exchange();
    },
    async submit(prompt: string) {
      if (!connected || !saved || !snapshot.view || snapshot.busy || saved.body || !prompt.trim()) {
        return;
      }
      const last = snapshot.view.turns.at(-1);
      if (last && last.status !== "completed") {
        return;
      }
      const command = chatCommand.parse({
        type: "message",
        command: crypto.randomUUID(),
        prompt,
        after: snapshot.view.latest,
      });
      if (saved.title === "New conversation") {
        saved = { ...saved, title: prompt.trim().slice(0, 45) };
      }
      await issue(command);
    },
    retry: () => (saved?.body ? exchange(saved.body) : Promise.resolve()),
    refresh: () => exchange(),
    resume: () =>
      snapshot.view?.latest
        ? issue({ type: "continue", root: snapshot.view.latest })
        : Promise.resolve(),
  };
}
