import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, expectTypeOf, it, onTestFinished } from "vitest";
import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import {
  InvocationError,
  createToolHost,
  defineTool,
  unwrap,
  type InvocationErrorCode,
  type InvocationErrorKind,
} from "@sweatpan.ts/tools";
import { projectToolContract } from "@sweatpan.ts/tools/internal";
import { defineToolUI } from "@sweatpan.tsx/chat";
import { createStandaloneClient } from "../../../../../apps/yo-chat-v2/src/standalone/client.ts";
import { createStandaloneHandlers } from "../../../../../apps/yo-chat-v2/src/standalone/server.ts";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { forEachRuntime } from "../runtime/assembly.ts";

const pickOption = defineEffect({
  key: "standalone/child/pick/1",
  context: z.object({ options: z.array(z.string()) }),
  response: z.string(),
});
const chooseChild = defineTool("standalone/child/1")
  .parameters(z.object({ topic: z.string() }))
  .elicits({ pick: pickOption })
  .execute(function* ({ topic }, ctx) {
    const picked = yield* ctx.elicit.pick({ options: [`${topic}-a`, `${topic}-b`] });
    if (!picked.ok) {
      throw new Error("Pick declined");
    }
    return picked.value;
  });
const chooseParent = defineTool("standalone/parent/1")
  .parameters(z.object({ topic: z.string() }))
  .capabilities({ choose: chooseChild })
  .execute(function* (input, ctx) {
    const picked = yield* unwrap(ctx.call.choose(input));
    return { picked };
  });
const confirmRoot = defineTool("standalone/confirm/1")
  .parameters(z.object({ label: z.string() }))
  .elicits({
    confirm: defineEffect({
      key: "standalone/confirm/answer/1",
      context: z.string(),
      response: z.boolean(),
    }),
  })
  .execute(function* ({ label }, ctx) {
    const confirmed = yield* ctx.elicit.confirm(label);
    return { confirmed: confirmed.ok && confirmed.value };
  });

function httpContext(method: string, execution: string, body?: unknown) {
  return {
    params: { execution },
    request: new Request(`http://localhost/tools/${execution}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  };
}

it("InvocationError kinds classify every code once for transport mapping", () => {
  const expected: Record<InvocationErrorCode, InvocationErrorKind> = {
    MISSING: "not-found",
    EXISTS: "conflict",
    PROGRAM_MISMATCH: "conflict",
    INPUT_CONFLICT: "conflict",
    REPLY_CONFLICT: "conflict",
    INPUT_REQUIRED: "invalid",
    INPUT_INVALID: "invalid",
    REPLY_INVALID: "invalid",
    GRANT_UNKNOWN: "stale",
    GRANT_REVOKED: "stale",
    TARGET_OUTSIDE_TREE: "forbidden",
    CONCURRENT_STEP: "usage",
    DRIVER_CLOSED: "usage",
  };
  for (const [code, kind] of Object.entries(expected) as [
    InvocationErrorCode,
    InvocationErrorKind,
  ][]) {
    const error = new InvocationError(code, { target: { execution: "e", program: "p" } });
    expect(error).toMatchObject({ code, kind, target: { execution: "e", program: "p" } });
  }
  expectTypeOf<InvocationError["kind"]>().toEqualTypeOf<InvocationErrorKind>();
});

forEachRuntime((runtime) => {
  it(`${runtime.name}: standalone HTTP surfaces composed child waits and accepts targeted child replies`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "standalone-child-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "tools.sqlite");
    let configurations = 0;
    const host = createToolHost(runtime, {
      name: "standalone-child",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(path)),
      *configure() {
        configurations++;
      },
    });
    const handlers = createStandaloneHandlers(runtime, host, chooseParent);
    const execution = "parent-1";

    const started = await handlers.POST(httpContext("POST", execution, { input: { topic: "x" } }));
    expect(started.status).toBe(200);
    const waiting = await started.json();
    expect(waiting).toMatchObject({
      version: "tool-http/2",
      execution,
      program: chooseParent.id,
      status: "waiting",
      questions: [],
      waiting: [
        {
          target: { program: chooseChild.id },
          effect: pickOption.id,
          input: { options: ["x-a", "x-b"] },
        },
      ],
    });
    expect(waiting.waiting).toHaveLength(1);
    const [wait] = waiting.waiting;
    expect(wait.target.execution).not.toBe(execution);
    const before = configurations;
    expect(await (await handlers.GET(httpContext("GET", execution))).json()).toEqual(waiting);
    expect(configurations).toBe(before);

    // A child reply validates against the child's declaration and names the child target.
    const invalid = await handlers.PUT(
      httpContext("PUT", execution, {
        target: wait.target,
        grant: wait.grant,
        outcome: { ok: true, value: 42 },
      }),
    );
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({ error: "REPLY_INVALID", target: wait.target });

    // Another invocation cannot answer this tree's child wait.
    await handlers.POST(httpContext("POST", "parent-2", { input: { topic: "y" } }));
    const outside = await handlers.PUT(
      httpContext("PUT", "parent-2", {
        target: wait.target,
        grant: wait.grant,
        outcome: { ok: true, value: "x-b" },
      }),
    );
    expect(outside.status).toBe(403);
    expect(await outside.json()).toMatchObject({
      error: "TARGET_OUTSIDE_TREE",
      target: wait.target,
    });
    expect(await (await handlers.GET(httpContext("GET", execution))).json()).toEqual(waiting);

    const answered = await handlers.PUT(
      httpContext("PUT", execution, {
        target: wait.target,
        grant: wait.grant,
        outcome: { ok: true, value: "x-b" },
      }),
    );
    expect(answered.status).toBe(200);
    const receipt = await answered.json();
    expect(receipt).toMatchObject({
      duplicate: false,
      view: { status: "completed", value: { picked: "x-b" } },
    });
    expect(await (await handlers.GET(httpContext("GET", execution))).json()).toEqual(receipt.view);

    const conflict = await handlers.PUT(
      httpContext("PUT", execution, {
        target: wait.target,
        grant: wait.grant,
        outcome: { ok: true, value: "x-a" },
      }),
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "REPLY_CONFLICT", target: wait.target });
  });

  it(`${runtime.name}: standalone HTTP maps invocation error kinds to statuses instead of 500`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "standalone-errors-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "tools.sqlite");
    const storage = sqliteToolStorage(runtime, () => new DatabaseSync(path));
    const host = createToolHost(runtime, { name: "standalone-errors", storage });
    const handlers = createStandaloneHandlers(runtime, host, confirmRoot);
    const target = (execution: string) => ({ execution, program: confirmRoot.id });

    const rejected = await handlers.POST(httpContext("POST", "bad-input", { input: { label: 7 } }));
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).toMatchObject({
      error: "INPUT_INVALID",
      target: target("bad-input"),
    });
    expect((await handlers.GET(httpContext("GET", "bad-input"))).status).toBe(404);

    const first = await (
      await handlers.POST(httpContext("POST", "first", { input: { label: "ship" } }))
    ).json();
    expect(first).toMatchObject({
      status: "waiting",
      waiting: [{ target: target("first"), input: "ship" }],
    });
    const second = await (
      await handlers.POST(httpContext("POST", "second", { input: { label: "hold" } }))
    ).json();

    // A grant from another execution is unknown authority for this one.
    const unknown = await handlers.PUT(
      httpContext("PUT", "first", {
        grant: second.waiting[0].grant,
        outcome: { ok: true, value: true },
      }),
    );
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toMatchObject({
      error: "GRANT_UNKNOWN",
      message: expect.stringContaining("interaction grant"),
      target: target("first"),
    });

    // Withdrawn authority is stale: the client should re-read, not see a server failure.
    await runtime.start(function* () {
      const store = yield* storage.acquire("second", confirmRoot.id);
      const journal = store.open();
      const state = yield* journal.read();
      if (state.status !== "running" || !state.pending) {
        throw new Error("Missing wait");
      }
      yield* journal.cancellation.request(state.pending.id, "withdrawn");
    }).result;
    const revoked = await handlers.PUT(
      httpContext("PUT", "second", {
        grant: second.waiting[0].grant,
        outcome: { ok: true, value: true },
      }),
    );
    expect(revoked.status).toBe(409);
    expect(await revoked.json()).toMatchObject({
      error: "GRANT_REVOKED",
      target: target("second"),
    });

    // Local programming errors keep the Start error boundary (500), not a wire status.
    const failing = createToolHost(runtime, {
      name: "standalone-usage",
      storage: {
        matches: storage.matches,
        *acquire() {
          throw new InvocationError("DRIVER_CLOSED");
        },
      },
    });
    await expect(
      createStandaloneHandlers(runtime, failing, confirmRoot).GET(httpContext("GET", "first")),
    ).rejects.toMatchObject({ code: "DRIVER_CLOSED", kind: "usage" });
  });

  it(`${runtime.name}: standalone example client retains exact answers across sequential transformed interactions`, async () => {
    const amount = defineEffect({
      key: "client/amount/1",
      context: z.string().transform((label) => ({ label })),
      response: z.string().regex(/^\d+$/).transform(Number),
    });
    const confirm = defineEffect({
      key: "client/confirm/1",
      context: z.number(),
      response: z.boolean(),
    });
    const tool = defineTool("client/sequence/1")
      .parameters(z.string())
      .elicits({ amount, confirm })
      .execute(function* (label, ctx) {
        const number = yield* ctx.elicit.amount(label);
        if (!number.ok) {
          return { amount: 0, confirmed: false };
        }
        const approved = yield* ctx.elicit.confirm(number.value);
        if (!approved.ok) {
          throw new Error("Confirmation declined");
        }
        return { amount: number.value, confirmed: approved.value };
      });
    defineToolUI(tool, {
      interactions: {
        // Generators take (input, ctx); the second parameter selects the generator signature.
        *amount(input, _ctx) {
          expectTypeOf(input).toEqualTypeOf<{ label: string }>();
          return "42";
        },
        *confirm(input, ctx) {
          expectTypeOf(input).toEqualTypeOf<number>();
          return input > 0 ? true : ctx.decline("nothing to confirm");
        },
      },
      summary: {
        amount: (props) => {
          expectTypeOf(props.input).toEqualTypeOf<{ label: string }>();
          if (props.phase === "sending" || props.phase === "replied") {
            // Local replies are resolved through the effect before rendering.
            expectTypeOf(props.value).toEqualTypeOf<number>();
          }
          return null;
        },
      },
      result: ({ value }) => {
        expectTypeOf(value).toEqualTypeOf<{ amount: number; confirmed: boolean }>();
        return null;
      },
    });
    const directory = mkdtempSync(join(tmpdir(), "standalone-tool-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "tools.sqlite");
    let configurations = 0;
    const host = createToolHost(runtime, {
      name: "sequence",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(path)),
      *configure() {
        configurations++;
      },
    });
    const handlers = createStandaloneHandlers(runtime, host, tool);
    const requests: { method: string; body: unknown }[] = [];
    const receipts: { receipt: string; duplicate: boolean }[] = [];
    let corrupt = true;
    let retained: string | null = null;
    const options = {
      endpoint: "/sequence",
      storage: () => ({
        getItem: () => retained,
        setItem: (_key: string, value: string) => {
          retained = value;
        },
      }),
      fetch: async (url: string, init: RequestInit) => {
        const request = new Request(new URL(url, "http://localhost"), init);
        const context = {
          request,
          params: { execution: new URL(request.url).pathname.split("/").at(-1)! },
        };
        requests.push({
          method: request.method,
          body: request.method === "GET" ? null : await request.clone().json(),
        });
        if (request.method === "GET") {
          const before = configurations;
          const response = await handlers.GET(context);
          expect(configurations).toBe(before);
          return response;
        }
        if (request.method === "POST") {
          return handlers.POST(context);
        }
        const response = await handlers.PUT(context);
        receipts.push(await response.clone().json());
        if (corrupt) {
          corrupt = false;
          return Response.json({ view: (await response.json()).view });
        }
        return response;
      },
    };
    let client = createStandaloneClient(projectToolContract(tool), options);
    onTestFinished(() => client.disconnect());
    await client.connect();
    expectTypeOf(client.start).parameter(0).toEqualTypeOf<string>();
    await client.start("Tickets");
    expect(configurations).toBeGreaterThan(0);
    const first = client.interaction("amount")!;
    expectTypeOf(first.input).toEqualTypeOf<{ label: string }>();
    expectTypeOf(first.respond).parameter(0).toEqualTypeOf<string>();
    expect(first.input).toEqual({ label: "Tickets" });
    const initial = client.interactions.getSnapshot()[0]!;
    expect(initial).toMatchObject({
      input: { label: "Tickets" },
      state: "waiting",
      delivery: "idle",
      canRespond: true,
    });
    expect(client.interaction("confirm")).toBeUndefined();
    await first.respond("bad");
    expect(client.getSnapshot().pending).toBe(false);
    expect(requests.filter((r) => r.method === "PUT")).toHaveLength(0);
    const deliveries: string[] = [];
    const unsubscribe = client.interactions.subscribe(() => {
      const question = client.interactions.getSnapshot()[0];
      if (question) {
        deliveries.push(question.delivery);
      }
    });
    await first.respond("12");
    unsubscribe();
    expect(deliveries).toContain("sending");
    expect(client.getSnapshot()).toMatchObject({ pending: true, error: "Invalid answer receipt" });
    expect(client.interaction("amount")).toBeUndefined();
    expect(client.interactions.getSnapshot()[0]).toMatchObject({
      id: initial.id,
      state: "waiting",
      delivery: "unconfirmed",
      canRespond: false,
      submitted: { ok: true, value: "12" },
    });
    client.disconnect();
    client = createStandaloneClient(projectToolContract(tool), options);
    const refreshedDeliveries: string[] = [];
    const stopObserving = client.interactions.subscribe(() => {
      const question = client.interactions.getSnapshot()[0];
      if (question) {
        refreshedDeliveries.push(question.delivery);
      }
    });
    await client.connect(); // observes second question, but does not lose the uncertain first answer
    stopObserving();
    expect(refreshedDeliveries).not.toContain("sending");
    expect(requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    expect(client.getSnapshot().pending).toBe(true);
    expect(client.interaction("confirm")).toBeUndefined();
    expect(client.interactions.getSnapshot()[0]).toMatchObject({
      id: initial.id,
      state: "replied",
      delivery: "unconfirmed",
      canRespond: false,
      submitted: { ok: true, value: "12" },
      outcome: { ok: true, value: 12 },
    });
    expect(client.interactions.getSnapshot()[1]).toMatchObject({
      state: "waiting",
      delivery: "idle",
      canRespond: false,
      input: 12,
    });
    expect(client.interactions.getSnapshot()[1]!.submitted).toBeUndefined();
    await client.retry();
    expect(requests.filter((r) => r.method === "PUT")[1]).toEqual(
      requests.filter((r) => r.method === "PUT")[0],
    );
    expect(receipts.map((receipt) => receipt.duplicate)).toEqual([false, true]);
    expect(receipts[0].receipt).toBe(receipts[1].receipt);
    const second = client.interaction("confirm")!;
    expectTypeOf(second.respond).parameter(0).toEqualTypeOf<boolean>();
    expect(second.input).toBe(12);
    // An old callback belongs to its disconnected receiver, not the replacement client.
    await first.respond("13");
    expect(requests.filter((r) => r.method === "PUT")).toHaveLength(2);
    await second.respond(true);
    expect(client.getSnapshot()).toMatchObject({
      pending: false,
      view: { status: "completed", value: { amount: 12, confirmed: true } },
    });
    await second.respond(false);
    expect(client.getSnapshot().error).toBeUndefined();
    expect(requests.filter((r) => r.method === "PUT")).toHaveLength(3);
    // A supported decline is an accepted domain outcome, not a delivery failure.
    await client.start("No tickets");
    const declined = client.interactions.getSnapshot()[0]!;
    expect(declined.decline).toBeDefined();
    await declined.decline!({ reason: "no-tickets" });
    expect(client.interactions.getSnapshot()[0]).toMatchObject({
      state: "replied",
      delivery: "idle",
      canRespond: false,
      outcome: { ok: false, error: { reason: "no-tickets" } },
    });
    expect(client.getSnapshot().view).toMatchObject({
      status: "completed",
      value: { amount: 0, confirmed: false },
    });
    const beforeStaleDecline = requests.length;
    await declined.decline!({ reason: "changed-mind" });
    expect(requests).toHaveLength(beforeStaleDecline);
    expect(client.getSnapshot().error).toBeUndefined();
  });
});
