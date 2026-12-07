import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";
import type { Runtime } from "@sweatpan.ts/runtime";
import { z } from "zod";
import { installAdmissionMode, createToolHost, defineTool } from "@sweatpan.ts/tools";
import { sqliteToolStorage } from "@sweatpan.ts/storage-sqlite/node";
import { playTtt } from "../../../../../apps/yo-chat-v2/src/tools/play-ttt.ts";
import { forEachRuntime } from "../runtime/assembly.ts";

forEachRuntime(<Y>(runtime: Runtime<Y>) => {
  it(`${runtime.name}: ordinary host middleware selects atomic admission policy`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "invocation-resolution-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const host = createToolHost(runtime, {
      name: "games",
      storage: sqliteToolStorage(runtime, () => new DatabaseSync(join(dir, "games.sqlite"))),
    });
    await expect(
      runtime.start(function* () {
        yield* installAdmissionMode(host, "resume-only");
        yield* host.operations.resolve(playTtt, "game", { input: { value: {} } });
      }).result,
    ).rejects.toMatchObject({ code: "MISSING" });
    // The installation ended with its owner: normal resolution can now create.
    await runtime.start(function* () {
      yield* host.operations.resolve(playTtt, "game", { input: { value: {} } });
      yield* host.operations.resolve(playTtt, "game");
    }).result;
    await expect(
      runtime.start(function* () {
        yield* installAdmissionMode(host, "create-only");
        yield* host.operations.resolve(playTtt, "game", { input: { value: {} } });
      }).result,
    ).rejects.toMatchObject({ code: "EXISTS" });
    // invoke delegates through resolve, so scoped admission middleware applies to invoke too.
    await expect(
      runtime.start(function* () {
        yield* installAdmissionMode(host, "create-only");
        yield* host.operations.invoke(playTtt, "game", {});
      }).result,
    ).rejects.toMatchObject({ code: "EXISTS" });
    // Explicit mode on resolve takes precedence over min-layer installAdmissionMode.
    await runtime.start(function* () {
      yield* installAdmissionMode(host, "create-only");
      yield* host.operations.resolve(playTtt, "game", { mode: "resume-only" });
    }).result;
    // Unadmitted run, respond, and interactions fail uniformly with MISSING; read stays observational.
    await expect(
      runtime.start(() => host.operations.run(playTtt, "never-admitted")).result,
    ).rejects.toMatchObject({ code: "MISSING" });
    await expect(
      runtime.start(() => host.operations.interactions(playTtt, "never-admitted")).result,
    ).rejects.toMatchObject({ code: "MISSING" });
    await expect(
      runtime.start(() =>
        host.operations.respond(playTtt, "never-admitted", {
          grant: { requestId: "r1", resolutionId: "res1" },
          outcome: { ok: true, value: { position: 4 } },
        }),
      ).result,
    ).rejects.toMatchObject({ code: "MISSING" });
    expect(
      await runtime.start(() => host.operations.read(playTtt, "never-admitted")).result,
    ).toBeUndefined();
    const otherTool = defineTool("resolution/other")
      .parameters(z.undefined())
      .execute(function* () {
        return "ok";
      });
    await expect(
      runtime.start(() => host.operations.read(otherTool, "game")).result,
    ).rejects.toMatchObject({ code: "PROGRAM_MISMATCH" });
    // Positional invocation distinguishes omitted input from explicit undefined.
    await expect(
      runtime.start(function* () {
        const driver = yield* host.drive(otherTool, "undef-case");
        return yield* driver.operations.next();
      }).result,
    ).rejects.toMatchObject({ code: "INPUT_REQUIRED" });
    await expect(
      runtime.start(function* () {
        const driver = yield* host.drive(otherTool, "undef-case", undefined);
        return yield* driver.operations.next();
      }).result,
    ).resolves.toEqual({ done: true, state: "completed", value: "ok" });
  });
});
