import { EventType } from "@ag-ui/core";
import { createNodeChatApp } from "@sweatpan.ts/agent/node";
import { defaultHttpChatEnvironment } from "@sweatpan.ts/chat-client";
import { createPiAiCatalogProvider } from "@sweatpan.ts/providers-pi-ai";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventSchemas } from "@ag-ui/core/schemas";
import { expect, it, onTestFinished } from "vitest";
import { createChatApp } from "@sweatpan.ts/agent";
import { chatCommand, chatQuestionView } from "@sweatpan.ts/protocols";
import { DEFAULT_CHAT_ERROR_MESSAGE } from "@sweatpan.ts/protocols-ag-ui";
import { DatabaseSync } from "node:sqlite";
import { createSqliteConversationStore } from "@sweatpan.ts/storage-sqlite";
import { createNodeSqliteConnection, v8Serializer } from "@sweatpan.ts/storage-sqlite/node";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime((runtime) => {
  it(`${runtime.name}: chat HTTP ingress rejects invalid commands before acquisition and masks execution failures`, async () => {
    let opened = 0;
    let sampled = 0;
    const databases: DatabaseSync[] = [];
    const app = createChatApp(runtime, {
      id: "acceptance/http/1",
      system: "Test chat",
      tools: [],
      *openStore() {
        opened++;
        const db = new DatabaseSync(":memory:");
        databases.push(db);
        yield* runtime.composition.ensure(function* () {
          db.close();
        });
        return createSqliteConversationStore({
          connection: createNodeSqliteConnection(db),
          serializer: v8Serializer,
        });
      },
      *sampling() {
        sampled++;
        throw new Error("secret-stack-detail");
      },
    });
    onTestFinished(() => {
      for (const db of databases) {
        expect(() => db.prepare("SELECT 1")).toThrow();
      }
    });
    const command = { type: "message", command: crypto.randomUUID(), prompt: "Hello", after: null };
    for (const thread of ["", "bad/thread", "x".repeat(201)]) {
      const request = new Request("http://localhost/chat/thread");
      expect((await app.handlers.GET({ request, params: { thread } })).status).toBe(400);
      expect(
        (
          await app.handlers.POST({
            request: new Request(request, { method: "POST", body: JSON.stringify(command) }),
            params: { thread },
          })
        ).status,
      ).toBe(400);
    }
    const post = (body: string, headers = {}) =>
      app.handlers.POST({
        request: new Request("http://localhost/chat/thread", { method: "POST", body, headers }),
        params: { thread: "thread" },
      });
    expect((await post(JSON.stringify(command), { Origin: "https://evil.example" })).status).toBe(
      403,
    );
    expect((await post("{")).status).toBe(400);
    for (const invalid of [
      { ...command, command: "not-a-uuid" },
      { ...command, prompt: "   " },
      { ...command, prompt: "x".repeat(8001) },
    ]) {
      expect(chatCommand.safeParse(invalid).success).toBe(false);
      expect((await post(JSON.stringify(invalid))).status).toBe(400);
    }
    const unsupported = app.handlers.ANY();
    expect(unsupported.status).toBe(405);
    expect(unsupported.headers.get("Allow")).toBe("GET, POST");
    const unread = await post(JSON.stringify(command));
    expect(unread.status).toBe(200);
    expect(unread.headers.get("Content-Type")).toContain("text/event-stream");
    expect(unread.headers.get("Cache-Control")).toBe("no-store");
    await unread.body!.cancel();
    expect({ opened, sampled }).toEqual({ opened: 0, sampled: 0 });
    const failed = await post(JSON.stringify(command));
    const text = await failed.text();
    expect(text).not.toContain("secret-stack-detail");
    const events = text
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => EventSchemas.parse(JSON.parse(frame.slice(6))));
    expect(events.at(-1)).toMatchObject({ type: "RUN_ERROR", message: DEFAULT_CHAT_ERROR_MESSAGE });
    expect(sampled).toBe(1);
    const read = await app.handlers.GET({
      request: new Request("http://localhost/chat/thread"),
      params: { thread: "thread" },
    });
    expect(await read.text()).toContain("RUN_FINISHED");
    expect(sampled).toBe(1);
    const question = {
      id: "question",
      root: "root",
      execution: "child",
      program: "review/1",
      effect: "confirm",
      input: {},
    };
    expect(chatQuestionView.safeParse({ ...question, state: "open" }).success).toBe(false);
    for (const state of ["blocked", "cancelled"]) {
      expect(chatQuestionView.safeParse({ ...question, state }).success).toBe(true);
    }
    expect(
      chatQuestionView.safeParse({ ...question, state: "answered", value: true }).success,
    ).toBe(true);
  });
});

it("Node preset reads an empty nested SQLite file without resolving its deliberately invalid model", async () => {
  const directory = mkdtempSync(join(tmpdir(), "node-chat-read-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, "nested", "chat.sqlite");
  const app = createNodeChatApp({
    id: "acceptance/node-read/1",
    database,
    model: "invalid-model",
    system: "Test",
    tools: [],
  });
  const response = await app.handlers.GET({
    request: new Request("http://localhost/chat/thread"),
    params: { thread: "thread" },
  });
  const events = (await response.text())
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => EventSchemas.parse(JSON.parse(frame.slice(6))));
  expect(events.at(-1)?.type).toBe("RUN_FINISHED");
  expect(events.find((event) => event.type === EventType.CUSTOM)).toMatchObject({
    name: "chat-view",
    value: { turns: [], latest: null },
  });
  expect(existsSync(database)).toBe(true);
  expect(() => defaultHttpChatEnvironment()).not.toThrow();
});

forEachRuntime((runtime) => {
  it(`${runtime.name}: catalog rejects malformed and unknown model slugs before inference`, async () => {
    await expect(createPiAiCatalogProvider(runtime, "no-slash")).rejects.toThrow("provider/model");
    await expect(createPiAiCatalogProvider(runtime, "openai/does-not-exist")).rejects.toThrow(
      "catalog",
    );
  });
});
