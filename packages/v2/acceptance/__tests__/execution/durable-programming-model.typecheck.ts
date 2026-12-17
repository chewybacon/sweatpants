import type { Outcome } from "@standard-durability/core";
import { defineEffect } from "@sweatpan.ts/core";
import type { Communication } from "@sweatpan.ts/durable/program";
import { defineFunction } from "@sweatpan.ts/hosting/program";
import { defineTool, type ToolResult } from "@sweatpan.ts/tools";
import { expectTypeOf } from "vitest";
import { z } from "zod";

const seat = defineEffect({
  key: "seat",
  failure: z.literal("decline"),
  context: z.string().transform((flight) => ({ flight })),
  response: z.object({ code: z.string() }),
  resolve: (context, raw) => context.flight + raw.code,
});
const approve = defineEffect({ key: "approve", context: z.string(), response: z.boolean() });
defineFunction({
  id: "choose",
  input: z.string().transform((flight) => ({ flight })),
  requires: { select: { seat } },
  *run(context, ctx) {
    expectTypeOf(context).toEqualTypeOf<{ flight: string }>();
    const chosen = yield* ctx.select.seat(context.flight);
    expectTypeOf(chosen).toEqualTypeOf<Outcome<string, "decline">>();
    // @ts-expect-error Only the alias declared in the projection is present.
    yield* ctx.select.approve(context.flight);
    // @ts-expect-error An already normalized context is not the caller's input.
    yield* ctx.select.seat(context);
    return chosen;
  },
});
const reserve = defineTool("reserve")
  .parameters(z.string())
  .elicits({ seat })
  .execute(
    function* (flight, ctx) {
      return yield* ctx.elicit.seat(flight);
    },
    { result: "outcome" },
  );
expectTypeOf<ToolResult<typeof reserve>>().toEqualTypeOf<Outcome<string, "decline">>();
const data = defineTool("data")
  .parameters(z.string())
  .execute(function* () {
    return { ok: false as const, error: "decline" as const };
  });
defineTool("invalid")
  .parameters(z.string())
  .execute(
    // @ts-expect-error Forwarding requires a declared Outcome, not a bare seat code.
    function* () {
      return "2B";
    },
    { result: "outcome" },
  );

defineTool("booking")
  .parameters(z.string())
  .capabilities({ approve, reserve, data })
  .elicits({ seat })
  .execute(function* (flight, ctx) {
    const reservation = yield* ctx.call.reserve(flight);
    expectTypeOf(reservation).toEqualTypeOf<Outcome<string, "decline">>();
    const plain = yield* ctx.call.data(flight);
    expectTypeOf(plain).toEqualTypeOf<Outcome<{ ok: false; error: "decline" }, never>>();
    const result = yield* ctx.call.approve(flight);
    expectTypeOf(result).toEqualTypeOf<Outcome<boolean, unknown>>();
    // @ts-expect-error Elicitation has one operation per alias, not a second registration API.
    yield* ctx.elicit("seat", flight);
    const selection = yield* ctx.elicit.seat(flight);
    expectTypeOf(selection).toEqualTypeOf<Outcome<string, "decline">>();
    // @ts-expect-error Resource operations belong to the framework, not to an application tool.
    yield* ctx.deferred(seat);
    return selection;
  });

export function* compose({ deferred, send }: Communication) {
  const reply = yield* deferred(seat);
  yield send(seat, { request: "SEA", replyTo: reply.address });
  yield send(reply.address, { ok: true, value: { code: "2B" } });
  yield send(reply.address, { ok: false, error: "decline" });
  // @ts-expect-error The operative sends the wire value, not the resolved seat string.
  yield send(reply.address, { ok: true, value: "2b" });
  // @ts-expect-error Only a declared decline can be sent.
  yield send(reply.address, { ok: false, error: "wrong" });
  // @ts-expect-error A return address cannot receive another request.
  yield send(reply.address, { request: "SEA", replyTo: reply.address });
  // @ts-expect-error Address accepts a different contract.
  yield send(approve, { request: "SEA", replyTo: reply.address });
  // @ts-expect-error Wrong input for this declaration.
  yield send(seat, { request: 2, replyTo: reply.address });
  return yield* reply;
}
