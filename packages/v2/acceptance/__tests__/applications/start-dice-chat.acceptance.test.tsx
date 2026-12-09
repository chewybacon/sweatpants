import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrictMode } from "react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, onTestFinished } from "vitest";
import {
  singleSampleStream,
  type ChatLoopRequest,
  type ChatRunEvent,
  type ChatSampling,
} from "@sweatpan.ts/chat";
import { chatView, iterateChatPartQuestions } from "@sweatpan.ts/chat/wire";
import { readDurableStreamResponse } from "@sweatpan.ts/durable-streams/client";
import type { ModelResponse } from "@sweatpan.ts/providers";
import { DiceChat } from "../../../../../apps/yo-chat-v2/src/dice/DiceChat.tsx";
import { diceChatConfig } from "../../../../../apps/yo-chat-v2/src/server/dice-chat-program.ts";
import { createDiceEffects } from "../../../../../apps/yo-chat-v2/src/server/dice-capabilities.ts";
import { createAcceptanceChatApp } from "../../examples/chat-app.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime((runtime) => {
  it(`${runtime.name}: dice chat rolls once on the server, plays the 3-step ctx.render reveal, and prevents reload re-rolls`, async () => {
    sessionStorage.clear();
    const directory = mkdtempSync(join(tmpdir(), "dice-chat-"));
    const connections: DatabaseSync[] = [];
    const requests: ChatLoopRequest[] = [];
    let rolls = 0;

    const effects = createDiceEffects(() => {
      rolls += 1;
      // Server rolls a 14 (+3 modifier = 17 vs DC 15 -> success).
      return 14;
    });

    const { handlers } = createAcceptanceChatApp(
      runtime,
      { ...diceChatConfig, effects },
      () => {
        const db = new DatabaseSync(join(directory, "chat.sqlite"));
        connections.push(db);
        return db;
      },
      async () => {
        const respond = (request: ChatLoopRequest) => {
          requests.push(structuredClone(request));
          const toolResult = [...request.history].reverse().find((entry) => entry.role === "tool");
          const content: ModelResponse["message"]["content"] = toolResult
            ? [
                {
                  type: "text",
                  text: `The guard steps aside after your roll: ${toolResult.content}`,
                },
              ]
            : [
                {
                  type: "tool-call",
                  toolCall: {
                    id: "check-1",
                    name: "skill_check",
                    input: { skill: "Persuasion", dc: 15, modifier: 3 },
                    thoughtSignature: null,
                  },
                },
              ];
          return {
            ok: true as const,
            value: {
              model: {
                id: "scripted-dm",
                name: "Scripted DM",
                provider: "test",
                api: "scripted",
                input: ["text"],
                output: ["text"],
                contextWindow: 8192,
                maxOutputTokens: 1024,
                reasoningLevels: [],
              },
              response: {
                message: { role: "assistant" as const, content },
                source: null,
                usage: null,
                stopReason: toolResult ? ("stop" as const) : ("tool-calls" as const),
                responseId: null,
                errorMessage: null,
              },
            },
          };
        };
        const sampling: ChatSampling<never> = {
          stream: (request) =>
            singleSampleStream(function* () {
              return respond(request);
            }),
        };
        return sampling;
      },
    );

    let activeThread = "";
    const send: typeof fetch = async (url, init) => {
      const request = new Request(
        new URL(url instanceof Request ? url.url : url, "http://localhost"),
        init,
      );
      const thread = decodeURIComponent(
        new URL(request.url).pathname.replace(/^\/api\/dice-chat\//, ""),
      );
      activeThread = thread;
      if (request.method === "GET") {
        return handlers.GET({ request, params: { thread } });
      }
      return handlers.POST({ request, params: { thread } });
    };

    onTestFinished(() => {
      for (const db of connections) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      rmSync(directory, { recursive: true, force: true });
    });

    const firstMount = render(
      <StrictMode>
        <DiceChat environment={{ fetch: send }} />
      </StrictMode>,
    );

    // 1. Trigger a skill check via the suggestion button.
    fireEvent.click(await firstMount.findByRole("button", { name: "Persuade the guard" }));

    // Step 1 of the generator: ReadyToRoll shows DC 15, +3, and "Roll d20".
    const rollButton = await firstMount.findByRole("button", { name: "Roll d20" });
    expect(firstMount.getByText("Difficulty Class 15")).toBeTruthy();
    expect(firstMount.getByText("Modifier +3")).toBeTruthy();
    expect(rolls).toBe(1);

    // Simulate a page reload BEFORE rolling: the recorded roll must NOT be re-rolled on the server.
    firstMount.unmount();
    const reopened = render(
      <StrictMode>
        <DiceChat environment={{ fetch: send }} />
      </StrictMode>,
    );
    const rollAgain = await reopened.findByRole("button", { name: "Roll d20" });
    expect(rolls).toBe(1);

    // 2. Click "Roll d20" -> Step 2 (RollingDie tumbles) -> Step 3 (RollReveal lands on 14 + 3 = 17).
    fireEvent.click(rollAgain);
    await reopened.findByText("Rolling…");

    const continueButton = await reopened.findByRole(
      "button",
      { name: "Continue" },
      { timeout: 3000 },
    );
    expect(reopened.getByText("14 +3 = 17 vs DC 15")).toBeTruthy();
    expect(reopened.getByText("Success")).toBeTruthy();
    // Reveal announces outcome in a live region and moves keyboard focus onto Continue.
    expect(
      reopened
        .getAllByRole("status")
        .some((node) => node.textContent?.includes("14 +3 = 17 vs DC 15")),
    ).toBe(true);
    expect(document.activeElement).toBe(continueButton);
    expect(rolls).toBe(1);

    // 3. Click "Continue" -> sends `{ acknowledged: true }` and lets the DM narrate the exact server roll.
    await act(async () => {
      fireEvent.click(continueButton);
    });

    await waitFor(() =>
      expect(reopened.getByText(/The guard steps aside after your roll:/)).toBeTruthy(),
    );
    expect(reopened.getByText(/Persuasion: 17 \(d20: 14, \+3\) vs DC 15/)).toBeTruthy();
    expect(rolls).toBe(1);

    // Confirm durable state on disk matches the single authoritative roll.
    expect(activeThread).toBeTruthy();
    const response = await handlers.GET({
      request: new Request(`http://localhost/api/dice-chat/${activeThread}`),
      params: { thread: activeThread },
    });
    const frames: ChatRunEvent[] = [];
    await readDurableStreamResponse(response, (item) => {
      frames.push(item as ChatRunEvent);
    });
    const lastWithView = [...frames]
      .reverse()
      .find((frame): frame is Extract<ChatRunEvent, { readonly view: unknown }> => "view" in frame);
    const view = chatView.parse(lastWithView?.view);
    expect(view.turns[0]?.status).toBe("completed");
    const questions = [...iterateChatPartQuestions(view.turns[0]!.messages[0]!.parts)];
    expect(questions).toHaveLength(1);
    expect(questions[0]?.state).toBe("answered");

    reopened.unmount();
    expect(rollButton).toBeTruthy();
  });
});
