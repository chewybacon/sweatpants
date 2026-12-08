import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrictMode } from "react";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineToolContract } from "@sweatpan.ts/tools/contract";
import type { ChatLoopRequest, ChatRunEvent, ChatSampling } from "@sweatpan.ts/chat";
import { chatView, iterateChatPartQuestions } from "@sweatpan.ts/chat/wire";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams/client";
import type { ModelResponse } from "@sweatpan.ts/providers";
import type { Runtime } from "@sweatpan.ts/runtime";
import {
  ToolView,
  defineToolUI,
  useChat,
  type InteractionSummaryProps,
  type ToolUI,
  type ToolUIError,
} from "@sweatpan.tsx/chat";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

const confirmShare = defineEffect({
  key: "acceptance/decline/confirm/1",
  context: z.object({ topic: z.string() }),
  response: z.object({ approved: z.literal(true) }),
});

/** Browser-safe contract: the browser may approve or decline sharing a topic. */
const shareContract = defineToolContract({
  id: "acceptance/decline/share/1",
  name: "share_topic",
  description: "Ask the user before sharing a topic.",
  parameters: z.object({ topic: z.string() }),
  elicits: { confirm: confirmShare },
  result: z.object({ shared: z.boolean(), reason: z.string().nullable() }),
});

/** A declined confirmation is authored control flow, not a delivery failure. */
const shareTopic = shareContract.execute(function* (input, ctx) {
  const reply = yield* ctx.elicit("confirm", { topic: input.topic });
  if (!reply.ok) {
    const failure = reply.error as { readonly reason?: unknown };
    return { shared: false, reason: String(failure.reason) };
  }
  return { shared: true, reason: null };
});

function ConfirmShare({
  topic,
  onRespond,
}: {
  readonly topic: string;
  readonly onRespond: (choice: "approve" | "decline") => void;
}) {
  return (
    <div>
      <p>Share {topic}?</p>
      <button onClick={() => onRespond("approve")}>Approve sharing</button>
      <button onClick={() => onRespond("decline")}>Decline sharing</button>
    </div>
  );
}

/** Single-step control: declines directly through `onDecline`, without a generator. */
function ShareStep({
  topic,
  isDisabled,
  onRespond,
  onDecline,
}: {
  readonly topic: string;
  readonly isDisabled?: boolean;
  readonly onRespond: (value: { readonly approved: true }) => void;
  readonly onDecline?: (reason?: unknown) => void;
}) {
  return (
    <div>
      <p>Share {topic} in one step?</p>
      <button disabled={isDisabled} onClick={() => onRespond({ approved: true })}>
        Approve in one step
      </button>
      <button disabled={isDisabled} onClick={() => onDecline?.({ reason: "one step" })}>
        Decline in one step
      </button>
    </div>
  );
}

function reasonOf(value: unknown) {
  return String((value as { readonly reason: string }).reason);
}

function ShareSummary(props: InteractionSummaryProps<typeof confirmShare>) {
  switch (props.phase) {
    case "declining":
      return <p>Declining: {reasonOf(props.reason)}</p>;
    case "decline-unconfirmed":
      // The matching interaction view carries the delivery error and its own recovery actions.
      return (
        <div>
          <p>Decline unconfirmed: {props.error}</p>
          {props.retry && <p>Interaction retry available</p>}
          {props.check && <p>Interaction check available</p>}
        </div>
      );
    case "declined":
      return <p>Declined: {reasonOf(props.reason)}</p>;
    case "replied":
      return <p>Approved</p>;
    default:
      return <p>Phase: {props.phase}</p>;
  }
}

function ShareResult({ value }: { readonly value: { shared: boolean; reason: string | null } }) {
  return <output>{value.shared ? "Shared" : `Not shared: ${value.reason ?? ""}`}</output>;
}

const shareUI = defineToolUI(shareContract, {
  interactions: {
    *confirm(input, ctx) {
      const choice = yield* ctx.render(ConfirmShare, { topic: input.topic });
      return choice === "approve"
        ? { approved: true as const }
        : ctx.decline({ reason: "not now" });
    },
  },
  summary: { confirm: ShareSummary },
  result: ShareResult,
});

const shareStepUI = defineToolUI(shareContract, {
  interactions: { confirm: ShareStep },
  summary: { confirm: ShareSummary },
  result: ShareResult,
});

function response(content: ModelResponse["message"]["content"]) {
  return {
    ok: true as const,
    value: {
      model: { id: "scripted", api: "scripted", provider: "scripted" },
      response: {
        message: { role: "assistant" as const, content },
        source: null,
        usage: null,
        stopReason: null,
        responseId: null,
        errorMessage: null,
      },
    },
  };
}

/** Scripted model: first call shares a topic (with leading text), then reports the tool result. */
function scriptedSampling(requests: ChatLoopRequest[]): ChatSampling<never> {
  return {
    stream(request) {
      return {
        *[Symbol.iterator]() {
          requests.push(structuredClone(request));
          const result = [...request.history].reverse().find((entry) => entry.role === "tool");
          const value = result
            ? response([{ type: "text", text: `Tool said: ${String(result.content)}` }])
            : response([
                { type: "text", text: "Let me ask first." },
                {
                  type: "tool-call",
                  toolCall: {
                    id: "share-call",
                    name: "share_topic",
                    input: { topic: "weather" },
                    thoughtSignature: null,
                  },
                },
              ]);
          return {
            *next() {
              return { done: true as const, value };
            },
          };
        },
      };
    },
  };
}

function createDeclineApp<Y>(runtime: Runtime<Y>) {
  const directory = mkdtempSync(join(tmpdir(), "chat-decline-"));
  const requests: ChatLoopRequest[] = [];
  const connections: DatabaseSync[] = [];
  const app = createAcceptanceChatApp(
    runtime,
    { id: "acceptance/decline-chat/1", system: "Share politely", tools: [shareTopic] },
    () => {
      const db = new DatabaseSync(join(directory, "chat.sqlite"));
      connections.push(db);
      return db;
    },
    async () => scriptedSampling(requests) as unknown as ChatSampling<Y>,
  );
  onTestFinished(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { app, requests, connections };
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

function ChatSurface({
  endpoint,
  tools,
  fetch: send,
  storage,
  onError,
}: {
  readonly endpoint: string;
  readonly tools: readonly ToolUI[];
  readonly fetch: typeof fetch;
  readonly storage: ReturnType<typeof memoryStorage>;
  readonly onError?: (failure: ToolUIError) => void;
}) {
  const chat = useChat({ endpoint, tools }, { fetch: send, storage });
  const { phase } = chat;
  return (
    <>
      <p data-testid="phase">{phase.kind}</p>
      <button disabled={phase.kind !== "idle"} onClick={() => void chat.send("Share the weather")}>
        Send
      </button>
      {chat.error && <p data-testid="session-error">{chat.error}</p>}
      {phase.kind === "unconfirmed" && (
        <>
          <button onClick={() => void phase.retry()}>Retry same command</button>
          <button onClick={() => void phase.check()}>Check status</button>
        </>
      )}
      {phase.kind === "unavailable" && (
        <button onClick={() => void phase.retry()}>Retry connection</button>
      )}
      {phase.kind === "paused" && <button onClick={() => void phase.resume()}>Continue</button>}
      {chat.messages.map((message) => (
        <section key={message.id} data-sender={message.role}>
          {message.parts.map((part, index) =>
            part.type === "tool" ? (
              <ToolView
                key={part.id}
                part={part}
                tools={tools}
                onError={onError}
                renderTool={({ part: tool, children, result }) => (
                  <article aria-label={tool.name}>
                    {children}
                    {result}
                  </article>
                )}
              />
            ) : (
              <p key={index}>{part.text}</p>
            ),
          )}
        </section>
      ))}
    </>
  );
}

forEachRuntime((runtime) => {
  it(`${runtime.name}: useChat delivers a generator decline over HTTP and renders the accepted declined state`, async () => {
    const { app, requests } = createDeclineApp(runtime);
    const endpoint = "/api/decline";
    const storageKey = `sweatpants:chat:${encodeURIComponent(endpoint)}`;
    const storage = memoryStorage();
    const declineBodies: string[] = [];
    const retainedAtSend: (string | undefined)[] = [];
    let releaseFirstDecline!: () => void;
    const firstDeclineHeld = new Promise<void>((resolve) => {
      releaseFirstDecline = resolve;
    });
    const send: typeof fetch = async (url, init) => {
      const request = new Request(new URL(String(url), "http://localhost"), init);
      const context = {
        request,
        params: { thread: new URL(request.url).pathname.split("/").at(-1)! },
      };
      if (request.method === "GET") {
        return app.handlers.GET(context);
      }
      const body = await request.clone().text();
      if (JSON.parse(body).type === "decline") {
        declineBodies.push(body);
        const retained = JSON.parse(storage.values.get(storageKey)!);
        retainedAtSend.push(
          retained.threads.find((thread: { thread: string }) => thread.thread === retained.current)
            ?.body,
        );
        if (declineBodies.length === 1) {
          // First attempt: observe in-flight state, then fail before delivery.
          await firstDeclineHeld;
          throw new Error("Offline before delivery");
        }
      }
      return app.handlers.POST(context);
    };
    const mount = () =>
      render(
        <StrictMode>
          <ChatSurface endpoint={endpoint} tools={[shareUI]} fetch={send} storage={storage} />
        </StrictMode>,
      );
    let ui = mount();
    onTestFinished(() => {
      releaseFirstDecline();
      ui.unmount();
    });
    await waitFor(() =>
      expect(ui.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(ui.getByRole("button", { name: "Send" }));
    await ui.findByText("Share weather?");
    expect(ui.getByText("Let me ask first.")).toBeTruthy();
    fireEvent.click(ui.getByRole("button", { name: "Decline sharing" }));

    // In flight: a local decline is never presented as an accepted decline, and a healthy
    // in-flight send is `sending` — never `unconfirmed` and never offering a Retry button.
    await ui.findByText("Declining: not now");
    expect(ui.queryByText(/^Declined:/)).toBeNull();
    expect(ui.getByTestId("phase").textContent).toBe("sending");
    expect(ui.queryByRole("button", { name: "Retry same command" })).toBeNull();
    expect(ui.queryByRole("button", { name: "Check status" })).toBeNull();
    expect(declineBodies).toHaveLength(1);
    // The exact command was persisted before it was sent.
    expect(retainedAtSend[0]).toBe(declineBodies[0]);
    expect(JSON.parse(declineBodies[0]!)).toMatchObject({
      type: "decline",
      error: { reason: "not now" },
    });
    releaseFirstDecline();
    // Lost delivery: the session is unconfirmed with explicit recovery, and the matching
    // interaction view carries the error plus its own retry/check.
    await ui.findByText("Decline unconfirmed: Offline before delivery");
    expect(ui.getByTestId("session-error").textContent).toBe("Offline before delivery");
    expect(ui.getByTestId("phase").textContent).toBe("unconfirmed");
    expect(ui.getByText("Interaction retry available")).toBeTruthy();
    expect(ui.getByText("Interaction check available")).toBeTruthy();
    expect(ui.getByRole("button", { name: "Check status" })).toBeTruthy();

    // Explicit retry resends the same retained body; the server accepts the decline.
    fireEvent.click(ui.getByRole("button", { name: "Retry same command" }));
    await ui.findByText("Declined: not now");
    await ui.findByText("Not shared: not now");
    await ui.findByText(/^Tool said:/);
    expect(declineBodies[1]).toBe(declineBodies[0]);
    expect(requests).toHaveLength(2);
    const toolMessage = requests[1]!.history.find((entry) => entry.role === "tool");
    expect(String(toolMessage?.content)).toContain("not now");

    // The server projects the accepted decline durably.
    const retained = JSON.parse(storage.values.get(storageKey)!);
    const read = await app.handlers.GET({
      request: new Request(`http://localhost${endpoint}/${retained.current}`),
      params: { thread: retained.current },
    });
    const events: ChatRunEvent[] = [];
    await readDurableStreamResponse(read, (item) => {
      events.push(item as ChatRunEvent);
    });
    const finished = events.at(-1);
    if (finished?.type !== "finished") {
      throw new Error("Expected finished event");
    }
    const view = chatView.parse(finished.view);
    const questions = [...iterateChatPartQuestions(view.turns[0]!.messages[0]!.parts)];
    expect(questions).toMatchObject([{ state: "declined", error: { reason: "not now" } }]);

    // A fresh mount renders the declined history from the server, not local state.
    ui.unmount();
    ui = mount();
    await ui.findByText("Declined: not now");
    expect(ui.getByText("Not shared: not now")).toBeTruthy();
    expect(ui.queryByRole("button", { name: "Decline sharing" })).toBeNull();
    expect(requests).toHaveLength(2);
  });

  it(`${runtime.name}: a thread whose tool contract is not registered still loads and shows a fallback`, async () => {
    const { app } = createDeclineApp(runtime);
    const endpoint = "/api/unregistered";
    const storage = memoryStorage();
    const send: typeof fetch = async (url, init) => {
      const request = new Request(new URL(String(url), "http://localhost"), init);
      const context = {
        request,
        params: { thread: new URL(request.url).pathname.split("/").at(-1)! },
      };
      return request.method === "GET" ? app.handlers.GET(context) : app.handlers.POST(context);
    };
    // Persist a thread with an open share question through a client that knows the contract.
    let ui = render(
      <ChatSurface endpoint={endpoint} tools={[shareUI]} fetch={send} storage={storage} />,
    );
    onTestFinished(() => ui.unmount());
    await waitFor(() =>
      expect(ui.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(ui.getByRole("button", { name: "Send" }));
    await ui.findByText("Share weather?");
    ui.unmount();

    // A client without that contract (unregistered or retired tool) reloads the same thread.
    ui = render(
      <StrictMode>
        <ChatSurface endpoint={endpoint} tools={[]} fetch={send} storage={storage} />
      </StrictMode>,
    );
    await ui.findByText("Let me ask first.");
    await ui.findByText(`No UI registered for ${shareContract.id}`);
    expect(ui.getByText("Share the weather")).toBeTruthy();
    expect(ui.queryByTestId("session-error")).toBeNull();
    expect(ui.queryByText("Share weather?")).toBeNull();
  });

  it(`${runtime.name}: a single-step component declines directly through onDecline`, async () => {
    const { app, requests } = createDeclineApp(runtime);
    const storage = memoryStorage();
    const declines: unknown[] = [];
    const send: typeof fetch = async (url, init) => {
      const request = new Request(new URL(String(url), "http://localhost"), init);
      const context = {
        request,
        params: { thread: new URL(request.url).pathname.split("/").at(-1)! },
      };
      if (request.method === "GET") {
        return app.handlers.GET(context);
      }
      const body = JSON.parse(await request.clone().text());
      if (body.type === "decline") {
        declines.push(body.error);
      }
      return app.handlers.POST(context);
    };
    const ui = render(
      <StrictMode>
        <ChatSurface
          endpoint="/api/step-decline"
          tools={[shareStepUI]}
          fetch={send}
          storage={storage}
        />
      </StrictMode>,
    );
    onTestFinished(() => ui.unmount());
    await waitFor(() =>
      expect(ui.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(ui.getByRole("button", { name: "Send" }));
    await ui.findByText("Share weather in one step?");
    fireEvent.click(ui.getByRole("button", { name: "Decline in one step" }));
    await ui.findByText("Declined: one step");
    await ui.findByText("Not shared: one step");
    expect(declines).toEqual([{ reason: "one step" }]);
    expect(ui.queryByRole("button", { name: "Decline in one step" })).toBeNull();
    expect(requests).toHaveLength(2);
  });

  it(`${runtime.name}: failed initial connect reports unavailable (not idle) and check reports running (not sending)`, async () => {
    const { app } = createDeclineApp(runtime);
    const storage = memoryStorage();
    let failInitial = true;
    let holdCheck = false;
    let failFirstDecline = true;
    let releaseCheck!: () => void;
    const checkHeld = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });
    const send: typeof fetch = async (url, init) => {
      const request = new Request(new URL(String(url), "http://localhost"), init);
      const context = {
        request,
        params: { thread: new URL(request.url).pathname.split("/").at(-1)! },
      };
      if (request.method === "GET") {
        if (failInitial) {
          throw new Error("Server unreachable");
        }
        if (holdCheck) {
          holdCheck = false;
          await checkHeld;
        }
        return app.handlers.GET(context);
      }
      const body = JSON.parse(await request.clone().text());
      if (body.type === "decline" && failFirstDecline) {
        failFirstDecline = false;
        throw new Error("Drop decline");
      }
      return app.handlers.POST(context);
    };
    const ui = render(
      <StrictMode>
        <ChatSurface
          endpoint="/api/unavailable-check"
          tools={[shareStepUI]}
          fetch={send}
          storage={storage}
        />
      </StrictMode>,
    );
    onTestFinished(() => ui.unmount());

    // Initial GET failed: phase is `unavailable` (never `idle`), Send stays disabled, Retry connection recovers.
    await ui.findByRole("button", { name: "Retry connection" });
    expect(ui.getByTestId("phase").textContent).toBe("unavailable");
    expect(ui.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);

    failInitial = false;
    fireEvent.click(ui.getByRole("button", { name: "Retry connection" }));
    await waitFor(() => expect(ui.getByTestId("phase").textContent).toBe("idle"));
    expect(ui.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false);

    // Trigger an unconfirmed decline, then click read-only `Check status`:
    // while GET is in flight, phase must be `running` (NOT `sending`).
    fireEvent.click(ui.getByRole("button", { name: "Send" }));
    await ui.findByText("Share weather in one step?");
    fireEvent.click(ui.getByRole("button", { name: "Decline in one step" }));
    await ui.findByRole("button", { name: "Check status" });
    expect(ui.getByTestId("phase").textContent).toBe("unconfirmed");

    holdCheck = true;
    fireEvent.click(ui.getByRole("button", { name: "Check status" }));
    await waitFor(() => expect(ui.getByTestId("phase").textContent).toBe("running"));
    releaseCheck();
    await waitFor(() => expect(ui.getByTestId("phase").textContent).toBe("unconfirmed"));
  });
});
