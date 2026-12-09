import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { Runtime } from "@sweatpan.ts/runtime";
import type { ModelProvider } from "@sweatpan.ts/providers";
import { createPiAiProvider } from "@sweatpan.ts/providers-pi-ai";
import type { ToolSampleEffect } from "@sweatpan.ts/tools/internal";
import { z } from "zod";

export function catalogProvider<Y>(runtime: Runtime<Y>, slug: string) {
  const slash = slug.indexOf("/");
  const models = builtinModels();
  const model = models.getModel(slug.slice(0, slash), slug.slice(slash + 1));
  if (slash < 1 || !model) {
    throw new Error(`Unknown provider/model: ${slug}`);
  }
  return createPiAiProvider(runtime, {
    model,
    stream: (selected, context, options) => models.streamSimple(selected, context, options),
  });
}

export function* sampleJson<Y>(
  provider: ModelProvider<Y>,
  { prompt, schema }: Parameters<ToolSampleEffect["call"]>[0],
) {
  const stream = yield* provider.stream({
    context: {
      messages: [
        { role: "user", content: `${prompt}\nReply with JSON matching ${JSON.stringify(schema)}` },
      ],
      tools: [],
    },
  });
  while (true) {
    const next = yield* stream.next();
    if (next.done) {
      const response = next.value;
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        throw new Error("Player sampling failed");
      }
      const text = response.message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      return z.json().parse(JSON.parse(text));
    }
  }
}
