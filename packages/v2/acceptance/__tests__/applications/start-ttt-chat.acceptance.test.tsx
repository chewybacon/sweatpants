import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrictMode } from "react";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { expect, expectTypeOf, it, onTestFinished } from "vitest";
import { createProviderChatSampling, type ChatCommand, type ChatRunEvent } from "@sweatpan.ts/chat";
import { chatView, iterateChatPartQuestions } from "@sweatpan.ts/chat/wire";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams/client";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { defineToolUI, type InteractionGenerator } from "@sweatpan.tsx/chat";
import { responsesServer } from "../../examples/openai-responses-server.ts";
import { Chat } from "../../../../../apps/yo-chat-v2/src/chat/Chat.tsx";
import { playTttContract } from "../../../../../apps/yo-chat-v2/src/ttt/contracts.ts";
import { pickMove, playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { plainChat } from "../../../../../apps/yo-chat-v2/src/server/plain-chat.ts";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { createLatch } from "@sweatpan.ts/testing";
import { forEachRuntime } from "../runtime/assembly.ts";

// TC-007 compile-time inference check (REQ-009): defineToolUI infers board input, response, and result from playTtt
const checkPickMove: InteractionGenerator<typeof pickMove> = function* (input) {
  expectTypeOf(input).toEqualTypeOf<{
    board: ("X" | "O" | null)[];
    seat: "X" | "O";
  }>();
  return { position: 0 };
};
it("tool UIs take browser contracts, not executable tools", () => {
  // @ts-expect-error executable tools are rejected at compile time and at runtime
  const define = () => defineToolUI(playTtt, {});
  expect(define).toThrow(/browser-safe tool contract/);
});
void defineToolUI(playTttContract, {
  interactions: { pickMove: checkPickMove },
  result: ({ value }) => {
    expectTypeOf(value).toMatchTypeOf<{
      board: ("X" | "O" | null)[];
      winner: "X" | "O" | null;
    }>();
    return null;
  },
});
void defineToolUI(playTttContract, {
  interactions: {
    // @ts-expect-error incompatible pickMove response shape must fail type checking
    *pickMove(_input, _ctx) {
      return { square: 0 };
    },
  },
});

forEachRuntime((runtime) => {
  it(`${runtime.name}: Markdown and tic-tac-toe threads survive reconnect, occupied moves and lost acknowledgement`, async () => {
    sessionStorage.clear();
    const directory = mkdtempSync(join(tmpdir(), "ttt-chat-"));
    const connections: DatabaseSync[] = [];
    const { requests, baseUrl } = await responsesServer(
      { text: ["## React Hooks\nUse `useState` to remember state."] },
      { tool: "play_ttt" },
      { text: ["X wins. Thanks for playing!"] },
    );
    const { handlers } = createAcceptanceChatApp(
      runtime,
      {
        id: "acceptance/ttt/1",
        system: "Chat and play tic-tac-toe",
        tools: [playTtt],
      },
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => {
        const { model, provider } = await createPiAiCatalogProvider(
          runtime,
          "openai/gpt-4o-mini",
          baseUrl,
        );
        return createProviderChatSampling(model, provider);
      },
    );
    let lose = true;
    const bodies: string[] = [];
    const send: typeof fetch = async (url, init) => {
      const request = new Request(
        new URL(url instanceof Request ? url.url : url, "http://localhost"),
        init,
      );
      const context = {
        request,
        params: { thread: new URL(request.url).pathname.split("/").at(-1)! },
      };
      if (request.method === "GET") {
        return handlers.GET(context);
      }
      const body = await request.clone().text();
      bodies.push(body);
      const response = await handlers.POST(context);
      if (lose && JSON.parse(body).type === "answer") {
        lose = false;
        await response.text();
        throw new Error("Lost move acknowledgement");
      }
      return response;
    };
    let ui: ReturnType<typeof render> | undefined;
    onTestFinished(() => {
      ui?.unmount();
      sessionStorage.clear();
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      rmSync(directory, { recursive: true, force: true });
    });
    const mount = () =>
      render(
        <StrictMode>
          <Chat fetch={send} />
        </StrictMode>,
      );
    const current = () =>
      JSON.parse(sessionStorage.getItem("sweatpants:chat:%2Fapi%2Fchat")!).current as string;
    async function exchange(thread: string, command: ChatCommand | null = null) {
      const context = {
        request: new Request(
          `http://localhost/api/chat/${thread}`,
          command ? { method: "POST", body: JSON.stringify(command) } : undefined,
        ),
        params: { thread },
      };
      const response = await (command ? handlers.POST(context) : handlers.GET(context));
      const events: ChatRunEvent[] = [];
      await readDurableStreamResponse(response, (item) => {
        events.push(item as ChatRunEvent);
      });
      const finished = events.at(-1);
      expect(finished?.type).toBe("finished");
      if (!finished || finished.type !== "finished") {
        throw new Error("Expected finished event");
      }
      return chatView.parse(finished.view);
    }
    ui = mount();
    await waitFor(() =>
      expect(
        ui!.getByRole("button", { name: "Explain React hooks" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    fireEvent.click(ui.getByRole("button", { name: "Explain React hooks" }));
    await ui.findByRole("heading", { name: "React Hooks" });
    expect(ui.queryByRole("button", { name: /^Square/ })).toBeNull();
    expect(requests[0].tools).toMatchObject([
      { name: "play_ttt", description: playTtt.description },
    ]);
    const threadA = current();
    // Streaming Markdown can render before the run confirms the turn.
    const newConversation = ui.getByRole("button", { name: "New conversation" });
    await waitFor(() => expect(newConversation.hasAttribute("disabled")).toBe(false));
    fireEvent.click(newConversation);
    await waitFor(() =>
      expect(ui!.getByRole("button", { name: "Play tic-tac-toe" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    fireEvent.click(ui.getByRole("button", { name: "Play tic-tac-toe" }));
    await ui.findByText("X to move");
    const threadB = current();
    expect(threadB).not.toBe(threadA);
    expect(ui.getAllByRole("button", { name: /^Square/ })).toHaveLength(9);
    const waiting = await exchange(threadB);
    ui.unmount();
    ui = mount();
    await ui.findByText("X to move");
    expect(await exchange(threadB)).toEqual(waiting);
    expect(requests).toHaveLength(2);
    fireEvent.click(ui.getByRole("button", { name: "Square 0" }));
    await ui.findByRole("alert");
    expect(ui.queryByRole("button", { name: /^Square/ })).toBeNull();
    expect(
      JSON.parse(sessionStorage.getItem("sweatpants:chat:%2Fapi%2Fchat")!).threads.find(
        (thread: { thread: string }) => thread.thread === threadB,
      ).body,
    ).toBe(bodies.at(-1));
    const lostBody = bodies.at(-1);
    fireEvent.click(ui.getByRole("button", { name: "Retry same command" }));
    await ui.findByText("O to move");
    expect(bodies.at(-1)).toBe(lostBody);
    expect(requests).toHaveLength(2);
    const afterX = await exchange(threadB);
    const question = [...iterateChatPartQuestions(afterX.turns[0].messages[0].parts)].find(
      (item) => item.state === "open",
    );
    if (!question || question.state !== "open") {
      throw new Error("Expected O question");
    }
    const rejected = await exchange(threadB, {
      type: "answer",
      root: question.root,
      execution: question.execution,
      grant: question.grant,
      value: { position: 0 },
    });
    const next = [...iterateChatPartQuestions(rejected.turns[0].messages[0].parts)].find(
      (item) => item.state === "open",
    );
    expect(next?.input).toEqual(question.input);
    expect(next?.id).not.toBe(question.id);
    ui.unmount();
    ui = mount();
    await ui.findByText("O to move");
    expect(ui.getByRole("button", { name: "Square 0: X" }).hasAttribute("disabled")).toBe(true);
    for (const [position, nextSeat] of [
      [3, "X"],
      [1, "O"],
      [4, "X"],
    ] as const) {
      fireEvent.click(ui.getByRole("button", { name: `Square ${position}` }));
      await ui.findByText(`${nextSeat} to move`);
    }
    fireEvent.click(ui.getByRole("button", { name: "Square 2" }));
    await ui.findByText("X wins!");
    await ui.findByText("X wins. Thanks for playing!");
    const result = { board: ["X", "X", "X", "O", "O", null, null, null, null], winner: "X" };
    expect(requests).toHaveLength(3);
    expect(requests[2].input.find((entry) => entry.type === "function_call_output")).toMatchObject({
      output: JSON.stringify(result),
    });
    expect(requests[2].input.filter((entry) => entry.role === "user")).toHaveLength(1);
    const completed = await exchange(threadB);
    expect(completed.turns).toHaveLength(1);
    expect(completed.turns[0].messages[0].parts.find((part) => part.type === "tool")).toMatchObject(
      {
        result,
      },
    );
    fireEvent.click(ui.getByRole("button", { name: "Explain React hooks" }));
    await ui.findByRole("heading", { name: "React Hooks" });
    expect(ui.queryByRole("button", { name: /^Square/ })).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: /Let.s play tic-tac-toe/ }));
    await ui.findByText("X wins!");
    await ui.findByText("X wins. Thanks for playing!");
    expect(requests).toHaveLength(3);
  });
});

forEachRuntime((runtime) => {
  it(`${runtime.name}: after the winning move is accepted, the server finishes the turn without a reader`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "ttt-server-owner-"));
    const connections: DatabaseSync[] = [];
    const asked = createLatch<void>();
    const reply = createLatch<void>();
    const finished = createLatch<void>();
    const winningMove = { position: 2 };
    const { requests, baseUrl } = await responsesServer(
      { tool: "play_ttt" },
      { parts: [{ type: "text", chunks: [{ delta: "X wins.", wait: reply.promise }] }] },
    );
    const app = createAcceptanceChatApp(
      runtime,
      {
        ...plainChat,
        *configureConversation(conversation) {
          yield* conversation.around({
            *respond([input], next) {
              yield* next(input);
              if (input.outcome.ok && isDeepStrictEqual(input.outcome.value, winningMove)) {
                finished.resolve();
              }
            },
          });
        },
      },
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => {
        const { model, provider } = await createPiAiCatalogProvider(
          runtime,
          "openai/gpt-4o-mini",
          baseUrl,
        );
        const sampling = createProviderChatSampling(model, provider);
        return {
          stream(request) {
            // A tool result in the model input means the final move was accepted.
            if (request.history.some((message) => message.role === "tool")) {
              asked.resolve();
            }
            return sampling.stream(request);
          },
        };
      },
    );
    onTestFinished(async () => {
      reply.resolve();
      await app.close();
      for (const db of connections) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
      rmSync(directory, { recursive: true, force: true });
    });
    const thread = "server-owned";
    const post = (command: ChatCommand, signal?: AbortSignal) =>
      app.handlers.POST({
        request: new Request(`http://localhost/api/chat/${thread}`, {
          method: "POST",
          body: JSON.stringify(command),
          signal,
        }),
        params: { thread },
      });
    async function view(response: Promise<Response>) {
      const events: ChatRunEvent[] = [];
      await readDurableStreamResponse(await response, (item) => {
        events.push(item as ChatRunEvent);
      });
      const last = events.at(-1);
      if (last?.type !== "finished") {
        throw new Error("Expected finished event");
      }
      return chatView.parse(last.view);
    }
    function answer(state: Awaited<ReturnType<typeof view>>, value: unknown): ChatCommand {
      for (const question of iterateChatPartQuestions(state.turns[0].messages[0].parts)) {
        if (question.state === "open") {
          const { root, execution, grant } = question;
          return { type: "answer", root, execution, grant, value };
        }
      }
      throw new Error("Expected an open board");
    }
    let state = await view(
      post({ type: "message", command: crypto.randomUUID(), prompt: "Play", after: null }),
    );
    for (const position of [0, 3, 1, 4]) {
      state = await view(post(answer(state, { position })));
    }
    const disconnect = new AbortController();
    const response = await post(answer(state, winningMove), disconnect.signal);
    expect(response.status).toBe(200);
    await asked.promise;
    // The reader leaves after acceptance, while the model reply is still held.
    disconnect.abort();
    await expect(response.arrayBuffer()).rejects.toThrow();
    reply.resolve();
    await finished.promise;
    expect(requests).toHaveLength(2);
    const reopened = await view(
      app.handlers.GET({
        request: new Request(`http://localhost/api/chat/${thread}`),
        params: { thread },
      }),
    );
    expect(reopened.turns[0]).toMatchObject({ status: "completed" });
    expect(reopened.turns[0].messages.at(-1)?.parts).toEqual([{ type: "text", text: "X wins." }]);
    expect(requests).toHaveLength(2);
  });
});
