import { serveChatWorker } from "@sweatpan.ts/agent/worker";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool, unwrap } from "@sweatpan.ts/tools";
import { z } from "zod";

// Independent worker deployment. Only program IDs and normalized data cross the port.
const seat = defineEffect({ key: "choose/1", context: z.string() });
const ticket = defineEffect({ key: "ticket/1", context: z.string() });
const reserve = defineTool("reserve-seat/1")
  .parameters(z.object({ flight: z.string() }))
  .elicits({ seat })
  .execute(function* ({ flight }, ctx) {
    if (flight === "denied") {
      return yield* ticket.call("undeclared");
    }
    if (flight === "failure") {
      throw new Error("Selected placement failed");
    }
    return yield* unwrap(ctx.elicit.seat("worker:" + flight));
  });
const book = defineTool("book-flight/1")
  .parameters(z.string())
  .capabilities({ reserve, ticket })
  .execute(function* (flight, ctx) {
    const resolved = yield* unwrap(ctx.call.reserve(flight));
    return yield* unwrap(ctx.call.ticket(resolved));
  });
await serveChatWorker({ id: "travel-worker", tools: [book] });
