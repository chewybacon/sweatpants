import { defineTool } from "@sweatpan.ts/tools";
import { z } from "zod";

export const summarizeTrip = defineTool("summarize_trip")
  .description("List issued tickets and flag trips that need review.")
  .parameters(z.object({ tickets: z.array(z.string()) }))
  .decides()
  .execute(function* ({ tickets }, ctx) {
    const decision = yield* ctx.decide({
      input: { tickets },
      question: {
        type: "bool",
        instructions: "Does the itinerary need review?",
        criteria: { true: "Multiple tickets", false: "Single ticket" },
      },
    });
    if (decision.answer.type !== "bool") {
      throw new Error("No review decision");
    }
    return { tickets, review: decision.answer.probability >= 0.5 };
  });
