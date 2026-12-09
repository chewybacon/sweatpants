import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createPiAiProvider } from "./provider.ts";
import { describePiAiModel } from "./model.ts";
import type { Runtime } from "@sweatpan.ts/runtime";

/** Resolve a provider/model slug and check credentials without exposing auth diagnostics. */
export async function createPiAiCatalogProvider<Y>(
  runtime: Runtime<Y>,
  slug: string,
  baseUrl: string | null = null,
) {
  const slash = slug.indexOf("/");
  if (slash <= 0 || slash === slug.length - 1) {
    throw new Error("Expected provider/model");
  }
  const providerName = slug.slice(0, slash);
  const modelId = slug.slice(slash + 1);
  const models = builtinModels();
  if (baseUrl !== null && providerName === "openai") {
    const openai = openaiProvider();
    models.setProvider({
      ...openai,
      baseUrl,
      getModels: () => openai.getModels().map((model) => ({ ...model, baseUrl })),
      getAllModels: () =>
        (openai.getAllModels?.() ?? openai.getModels()).map((model) => ({ ...model, baseUrl })),
    });
  }
  const selected = models.getModel(providerName, modelId);
  if (!selected) {
    throw new Error("Configured model is not in the installed Pi catalog");
  }
  // Resolve configuration before opening the DB or accepting a durable turn.
  // Never print the returned credential or provider auth diagnostics.
  let configured = false;
  try {
    configured = Boolean(await models.getAuth(selected));
  } catch {
    throw new Error(
      `Authentication setup failed for ${providerName}. Check the server credentials.`,
    );
  }
  if (!configured) {
    throw new Error(
      `No credentials configured for ${providerName}. Configure the provider credential before starting chat.`,
    );
  }
  const model = describePiAiModel(selected);
  const provider = createPiAiProvider(runtime, {
    model: selected,
    stream: (sdkModel, context, options) => models.streamSimple(sdkModel, context, options),
  });
  return { model, provider };
}
