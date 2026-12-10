import { z } from "zod";
import { defineEffect } from "@sweatpan.ts/core";

// Only data crosses the journal. The guest retains any authored output parser.
export const toolSample = defineEffect({
  key: "sweatpants/tool-sample/1",
  context: z.object({
    prompt: z.string(),
    schema: z.record(z.string(), z.unknown()).optional(),
    maxTokens: z.number().int().positive().optional(),
  }),
  response: z.json(),
});
