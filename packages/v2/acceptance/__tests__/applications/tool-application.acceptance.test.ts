import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { isDeepStrictEqual } from "node:util";
import { expect, expectTypeOf, it, onTestFinished } from "vitest";
import { z } from "zod";
import { defineEffect, type CapabilityRequest } from "@sweatpan.ts/core";
import { createToolHost, defineTool } from "@sweatpan.ts/tools";
import {
  createToolSession,
  installElicitHandlers,
  installToolRouting,
} from "@sweatpan.ts/tools/internal";
import { childHostingResult } from "@sweatpan.ts/hosting";
import { createHostedRecovery, createSqliteJournalRig } from "@sweatpan.ts/testing";
import type { Runtime } from "@sweatpan.ts/runtime";
import { forEachRuntime } from "../runtime/assembly.ts";

const lookup = defineEffect({
  key: "tool-app.lookup/1",
  context: z.string(),
  response: z.string(),
});
const approve = defineEffect({
  key: "tool-app.approve/1",
  context: z.string(),
  response: z.boolean(),
});

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  for (const recording of [false, true]) {
    it(`${runtime.name} recorded=${recording}: reopened tool parents admit owned children without reacquiring their bodies`, async () => {
      let reads = 0;
      let parentAcquisitions = 0;
      let childRuns = 0;
      let answerChild = false;
      const records: string[] = [];
      const child = defineTool("tool-app/nested-child/1")
        .parameters(z.string())
        .capabilities({ lookup })
        .elicits({ approve })
        .execute(function* (input, ctx) {
          const found = yield* ctx.capabilities.lookup(input);
          const answer = yield* ctx.elicit.approve(input);
          if (!found.ok || !answer.ok || !answer.value) {
            throw new Error("Child rejected");
          }
          return found.value;
        });
      const parent = defineTool("tool-app/nested-parent/1")
        .parameters(z.string())
        .capabilities({ child })
        .execute(function* (input, ctx) {
          parentAcquisitions++;
          if (recording) {
            yield* ctx.await(
              async () => {
                records.push("before");
                return "before";
              },
              { record: { key: "before" } },
            );
          }
          const result = yield* ctx.capabilities.child(input);
          if (!result.ok) {
            throw new Error("Child failed");
          }
          if (recording) {
            yield* ctx.await(
              async () => {
                records.push("after");
                return "after";
              },
              { record: { key: "after" } },
            );
          }
          return result.value;
        });
      const otherChild = defineTool("tool-app/other-child/1")
        .parameters(child.context)
        .capabilities(child.capabilities)
        .elicits(child.elicits)
        .execute(child.body);
      const store = createSqliteJournalRig<string, CapabilityRequest, unknown, string, unknown, Y>({
        program: parent.id,
        equals: isDeepStrictEqual,
      });
      onTestFinished(() => store.close());
      const invoke = (start = false, granted = true) =>
        runtime.start(function* () {
          const session = createToolSession(
            runtime,
            granted ? parent : { ...parent, capabilities: { child: otherChild } },
            {
              journal: store.open(),
              matches: isDeepStrictEqual,
              *configure({ host, journal }) {
                yield* installToolRouting(runtime, host, journal, {
                  tool: child,
                  outcome(value: string) {
                    return { ok: true, value: { ok: true, value } };
                  },
                  *run(owned) {
                    childRuns++;
                    const childSession = createToolSession(runtime, child, {
                      journal: owned.journal,
                      child: owned.link,
                      matches: isDeepStrictEqual,
                      *configure({ effects }) {
                        yield* effects.install(lookup, function* (input) {
                          reads++;
                          return { ok: true, value: `found:${input}` };
                        });
                      },
                    });
                    let result = yield* childSession.run();
                    if (answerChild && result.state === "waiting") {
                      yield* childSession.respond(result.grant, { ok: true, value: true });
                      result = yield* childSession.run();
                    }
                    return childHostingResult(result);
                  },
                });
              },
            },
          );
          return yield* start ? session.start("colony") : session.run();
        }).result;
      const parked = await invoke(true);
      expect(parked.state).toBe("child");
      expect(parentAcquisitions).toBe(1);
      expect(reads).toBe(1);
      store.reopen();
      await expect(invoke()).resolves.toEqual(parked);
      expect(parentAcquisitions).toBe(1);
      expect(reads).toBe(1);
      expect(childRuns).toBe(2);
      // A route does not grant authority, including for a persisted child.
      await expect(invoke(false, false)).rejects.toThrow("Effect is not granted");
      expect(childRuns).toBe(2);
      answerChild = true;
      store.reopen();
      await expect(invoke()).resolves.toEqual({ state: "completed", value: "found:colony" });
      expect(parentAcquisitions).toBe(2);
      expect(reads).toBe(1);
      expect(records).toEqual(recording ? ["before", "after"] : []);
      store.reopen();
      await expect(invoke()).resolves.toEqual({ state: "completed", value: "found:colony" });
      expect(parentAcquisitions).toBe(2);
      expect(reads).toBe(1);
      expect(childRuns).toBe(3);
    });
  }

  for (const placement of ["local", "serialized"] as const) {
    it(`${runtime.name} ${placement}: application commands preserve scoped drivers, middleware and admitted recovery`, async () => {
      let normalizations = 0;
      const tool = defineTool("tool-app/1")
        .parameters(
          z.string().transform((input) => {
            normalizations++;
            return { label: input.trim() };
          }),
        )
        .capabilities({ lookup })
        .elicits({ approve })
        .execute(function* ({ label }, ctx) {
          const found = yield* ctx.capabilities.lookup(label);
          if (!found.ok) {
            throw new Error("Lookup rejected");
          }
          const answer = yield* ctx.elicit.approve(found.value);
          if (!answer.ok) {
            throw new Error("Approval rejected");
          }
          return { label: found.value, approved: answer.value };
        });
      const store = createSqliteJournalRig<
        { label: string; approved: boolean },
        CapabilityRequest,
        unknown,
        string,
        unknown,
        Y
      >({ program: tool.id, equals: isDeepStrictEqual });
      onTestFinished(() => store.close());
      const identity = runtime.composition.createContext<string>("requester");
      const port = runtime.composition.createApi("directory", {
        *lookup(label: string) {
          return `default:${label}`;
        },
      });
      const acquired: string[] = [];
      const requesters: string[] = [];
      let opened = 0,
        closed = 0,
        delivered = 0,
        intercepted = 0,
        starts = 0;
      const app = createToolHost(runtime, {
        name: "approval-app",
        recovery:
          placement === "serialized"
            ? (options) => createHostedRecovery(runtime, options)
            : undefined,
        storage: {
          matches: isDeepStrictEqual,
          *acquire() {
            opened++;
            yield* runtime.composition.ensure(function* () {
              closed++;
            });
            return store;
          },
        },
        *configure({ effects, acquisition, recovery }) {
          requesters.push(yield* identity.expect());
          yield* effects.install(lookup, function* (label) {
            delivered++;
            return { ok: true, value: yield* port.operations.lookup(label) };
          });
          yield* effects.api(lookup).around({
            *handle(args, next) {
              intercepted++;
              return yield* next(...args);
            },
          });
          yield* acquisition.around({
            *acquire([input], next) {
              acquired.push((input as { label: string }).label);
              return yield* next(input);
            },
          });
          yield* recovery.execution.around({
            *start(args, next) {
              starts++;
              return yield* next(...args);
            },
          });
        },
      });
      const first = await runtime.start(function* () {
        yield* identity.set("alice");
        yield* port.install({
          *lookup(label) {
            return `parent:${label}`;
          },
        });
        let admissions = 0;
        yield* app.around({
          *resolve(args, next) {
            admissions++;
            return yield* next(...args);
          },
        });
        const report = yield* runtime.composition.scoped(function* () {
          yield* port.install({
            *lookup(label) {
              return `child:${label}`;
            },
          });
          return yield* app.operations.invoke(tool, store.id, "  card  ");
        });
        expect(admissions).toBe(1);
        expect(yield* port.operations.lookup("card")).toBe("parent:card");
        return report;
      }).result;
      expect(first.state).toBe("waiting");
      expect(delivered).toBe(1);
      expect(intercepted).toBe(1);
      expect(acquired).toEqual(["card"]);
      expect(opened).toBe(closed);
      const snapshot = await runtime.start(function* () {
        yield* identity.set("alice");
        return yield* app.operations.read(tool, store.id);
      }).result;
      if (!snapshot || snapshot.status !== "running" || first.state !== "waiting") {
        throw new Error("Expected a parked question");
      }
      expect(snapshot.interactionHistory).toMatchObject([
        { state: "waiting", input: "child:card" },
      ]);
      const grant = first.interactions[0].grant;
      const accepted = await runtime.start(function* () {
        yield* identity.set("bob");
        return yield* app.operations.respond(tool, store.id, {
          grant,
          outcome: { ok: true, value: true },
        });
      }).result;
      expect(accepted.duplicate).toBe(false);
      expect(acquired).toHaveLength(1); // acceptance does not advance a Guest
      store.reopen();
      const completed = await runtime.start(function* () {
        yield* identity.set("recovery-worker");
        yield* port.install({
          lookup(): never {
            throw new Error("Accepted work was redelivered");
          },
        });
        return yield* app.operations.run(tool, store.id);
      }).result;
      expect(completed).toMatchObject({
        state: "completed",
        value: { label: "child:card", approved: true },
      });
      expect(normalizations).toBe(1);
      expect(delivered).toBe(1);
      expect(intercepted).toBe(1);
      expect(starts).toBe(2);
      expect(acquired).toEqual(["card", "card"]);
      // Only advancement configures a session.
      expect(requesters).toEqual(["alice", "recovery-worker"]);
      expect(opened).toBe(closed);
      await expect(
        runtime.start(() => app.operations.run(tool, store.id)).result,
      ).rejects.toThrow();
      expect(opened).toBe(closed); // configuration failure still closes its command scope
    });
  }

  it(`${runtime.name}: configured elicitation routing overrides the default wait and journal identity is checked`, async () => {
    const tool = defineTool("tool-app/server-answer/1")
      .parameters(z.object({}))
      .elicits({ approve })
      .execute(function* (_, ctx) {
        const reply = yield* ctx.elicit.approve("continue?");
        if (!reply.ok) {
          throw new Error("Declined");
        }
        return reply.value;
      });
    const store = createSqliteJournalRig<boolean, CapabilityRequest, unknown, string, unknown, Y>({
      program: tool.id,
      equals: isDeepStrictEqual,
    });
    onTestFinished(() => store.close());
    const app = createToolHost(runtime, {
      name: "server-answer",
      storage: {
        matches: isDeepStrictEqual,
        *acquire() {
          return store;
        },
      },
      *configure({ effects }) {
        yield* installElicitHandlers(effects, tool, {
          *approve() {
            return { ok: true, value: true };
          },
        });
      },
    });
    expect(
      await runtime.start(() => app.operations.invoke(tool, store.id, {})).result,
    ).toMatchObject({
      state: "completed",
      value: true,
    });
    await expect(
      runtime.start(() => app.operations.read(tool, "wrong-execution")).result,
    ).rejects.toThrow("does not match");
  });

  it(`${runtime.name}: direct sessions reject another program before answer validation or terminal reads`, async () => {
    const tool = defineTool("tool-app/original/1")
      .parameters(z.object({}))
      .elicits({ approve })
      .execute(function* (_, ctx) {
        const reply = yield* ctx.elicit.approve("continue?");
        if (!reply.ok) {
          throw new Error("Declined");
        }
        return reply.value;
      });
    const wrongQuestion = defineEffect({
      key: approve.id,
      context: z.string(),
      response: z.string(),
    });
    const wrongTool = defineTool("tool-app/wrong/1")
      .parameters(z.object({}))
      .elicits({ approve: wrongQuestion })
      .execute(function* () {
        return true;
      });
    const store = createSqliteJournalRig<boolean, CapabilityRequest, unknown, string, unknown, Y>({
      program: tool.id,
      equals: isDeepStrictEqual,
    });
    onTestFinished(() => store.close());
    const original = createToolSession(runtime, tool, {
      journal: store.open(),
      matches: isDeepStrictEqual,
    });
    let configured = 0;
    const wrong = createToolSession(runtime, wrongTool, {
      journal: store.open(),
      matches: isDeepStrictEqual,
      *configure() {
        configured++;
      },
    });
    await runtime.start(() => original.start({})).result;
    const waiting = await runtime.start(() => original.read()).result;
    if (!waiting.publications?.[0]?.blocking) {
      throw new Error("Expected question");
    }
    const grant = waiting.publications[0].grant;
    await expect(
      runtime.start(() => wrong.respond(grant, { ok: true, value: "not-a-boolean" })).result,
    ).rejects.toThrow("program does not match");
    await expect(runtime.start(() => wrong.start({})).result).rejects.toThrow(
      "program does not match",
    );
    await expect(runtime.start(() => wrong.run()).result).rejects.toThrow("program does not match");
    await expect(runtime.start(() => wrong.read()).result).rejects.toThrow(
      "program does not match",
    );
    const unchanged = await runtime.start(() => original.read()).result;
    expect(unchanged.revision).toBe(waiting.revision);
    expect(unchanged.frontier).toEqual(waiting.frontier);
    expect(unchanged.publications).toEqual(waiting.publications);
    expect(configured).toBe(0);
    await runtime.start(() => original.respond(grant, { ok: true, value: true })).result;
    expect(await runtime.start(() => original.run()).result).toMatchObject({
      state: "completed",
      value: true,
    });
    // Completion must not bypass the identity check merely because no Guest is acquired.
    await expect(runtime.start(() => wrong.run()).result).rejects.toThrow("program does not match");
    await expect(runtime.start(() => wrong.read()).result).rejects.toThrow(
      "program does not match",
    );
  });

  it(`${runtime.name}: application reads detach observations before their SQLite connection closes`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "tool-app-read-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "journal.sqlite");
    const connections: DatabaseSync[] = [];
    const tool = defineTool("tool-app/detached-read/1")
      .parameters(z.object({}))
      .elicits({ approve })
      .execute(function* (_, ctx) {
        const reply = yield* ctx.elicit.approve("continue?");
        if (!reply.ok) {
          throw new Error("Declined");
        }
        return reply.value;
      });
    const app = createToolHost(runtime, {
      name: "detached-read",
      storage: sqliteToolStorage(runtime, () => {
        const db = new DatabaseSync(path);
        connections.push(db);
        return db;
      }),
      *configure({ effects }) {
        yield* installElicitHandlers(effects, tool, {
          *approve() {
            return { ok: true, value: true };
          },
        });
      },
    });
    await runtime.start(function* () {
      const driver = yield* app.drive(tool, "detached", { input: {} });
      yield* driver.operations.next();
    }).result;
    const snapshot = await runtime.start(() => app.operations.read(tool, "detached")).result;
    if (!snapshot) {
      throw new Error("Expected completed snapshot");
    }
    expect(snapshot).toMatchObject({ status: "completed", value: true, frontier: { position: 1 } });
    expectTypeOf(snapshot.status === "completed" ? snapshot.value : true).toEqualTypeOf<boolean>();
    // The host projects declared questions; no connection-bound history reader escapes.
    expect(snapshot.interactionHistory).toEqual([
      {
        sequence: 0,
        effect: approve.id,
        input: "continue?",
        state: "replied",
        outcome: { ok: true, value: true },
      },
    ]);
    expect(snapshot).not.toHaveProperty("history");
    expectTypeOf<"history" extends keyof typeof snapshot ? true : false>().toEqualTypeOf<false>();
    expect(structuredClone(snapshot)).toEqual(snapshot);
    expect(connections).toHaveLength(3);
    for (const db of connections) {
      expect(() => db.prepare("SELECT 1")).toThrow();
    }
  });
});
