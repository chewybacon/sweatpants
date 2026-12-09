import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";
import { defineTool } from "@sweatpan.ts/tools";

export const receive = Symbol("deliver elicit to hosted agent");

// One dispatch, not the application's wiring. Admission records its addressee;
// its terminal value is the raw reply until the asking session consumes it.
const reply = defineEffect({
  key: "local/dispatch-reply/1",
  context: z.null(),
  response: z.json(),
});
export const dispatch = defineTool("local/dispatch/1")
  .parameters(z.string())
  .elicits({ reply })
  .execute(function* (_, ctx) {
    const answer = yield* ctx.elicit("reply", null);
    if (!answer.ok) {
      throw new Error("Dispatch failed");
    }
    return answer.value;
  });
