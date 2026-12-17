import { configureFramework } from "@sweatpan.ts/agent/node";
import { defineTool, unwrap, type ToolInput, type ToolResult } from "@sweatpan.ts/tools";
import { defineEffect } from "@sweatpan.ts/core";
import type { GuestPlacement } from "@sweatpan.ts/execution";
import { expectTypeOf } from "vitest";
import { z } from "zod";

const service = defineEffect({ key: "price", context: z.string(), response: z.number() });
const seat = defineTool("seat/1")
  .parameters(z.string().transform((code) => ({ code })))
  .execute(function* (input) {
    expectTypeOf(input).toEqualTypeOf<{ code: string }>();
    return input.code;
  });
const parent = defineTool("parent/1")
  .parameters(z.string())
  .capabilities({ seat })
  .execute(function* (input, ctx) {
    const code = yield* unwrap(ctx.call.seat(input));
    expectTypeOf(code).toEqualTypeOf<string>();
    // @ts-expect-error wire input is not normalized input
    yield* ctx.capabilities.seat({ code });
    return code.length;
  });
expectTypeOf<ToolInput<typeof seat>>().toEqualTypeOf<string>();
expectTypeOf<ToolResult<typeof parent>>().toEqualTypeOf<number>();
declare const invalid: GuestPlacement<"other runtime">;
configureFramework({
  database: "travel.sqlite",
  routing: { fallback: "none", revision: "travel/1" },
  *effects({ effects }) {
    yield* effects.install(seat, { kind: "owned", revision: "seats/1" });
    yield* effects.install(service, function* (key) {
      return { ok: true as const, value: key.length };
    });
    // @ts-expect-error a durable function cannot be an ordinary service
    yield* effects.install(seat, function* () {
      return { ok: true as const, value: "seat" };
    });
    // @ts-expect-error synchronous handlers cannot replace durable calls either
    yield* effects.provide(seat, () => "seat");
    // @ts-expect-error a service is not an authored program
    yield* effects.install(service, { kind: "owned", revision: "service/1" });
    // @ts-expect-error incompatible runtime
    yield* effects.install(seat, { kind: "owned", revision: "worker/1", placement: invalid });
    // @ts-expect-error no implicit revision
    yield* effects.install(seat, { kind: "owned" });
    // @ts-expect-error only owned strategies are supported
    yield* effects.install(seat, { kind: "inline", revision: "seats/1" });
  },
});
