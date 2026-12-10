import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { DecisionError } from "@sweatpan.ts/providers";
import { createPiAiProvider } from "./provider.ts";
import { createPiAiDecisionProvider } from "./decision.ts";
import { describePiAiModel } from "./model.ts";
import type { Runtime } from "@sweatpan.ts/runtime";

function parseModelSlug(slug: string): { readonly providerName: string; readonly modelId: string } {
  const slash = slug.indexOf("/");
  if (slash <= 0 || slash === slug.length - 1) {
    throw new Error("Expected provider/model");
  }
  return { providerName: slug.slice(0, slash), modelId: slug.slice(slash + 1) };
}

function loadCatalogModels(providerName: string, baseUrl: string | null) {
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
  return models;
}

/** Resolve a provider/model slug and check credentials without exposing auth diagnostics. */
export async function createPiAiCatalogProvider<Y>(
  runtime: Runtime<Y>,
  slug: string,
  baseUrl: string | null = null,
) {
  const { providerName, modelId } = parseModelSlug(slug);
  const models = loadCatalogModels(providerName, baseUrl);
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

/** Resolve a classifier `provider/model` slug and check credentials without exposing auth diagnostics. */
export async function createPiAiCatalogDecisionProvider<Y>(
  runtime: Runtime<Y>,
  slug: string,
  baseUrl: string | null = null,
) {
  const { providerName, modelId } = parseModelSlug(slug);
  const models = loadCatalogModels(providerName, baseUrl);
  const selected = models.getModelOfType("classifier", providerName, modelId);
  if (!selected) {
    throw new DecisionError(
      "decision_model_unavailable",
      `Configured decision model is not in the installed Pi classifier catalog: ${slug}`,
    );
  }
  let configured = false;
  try {
    configured = Boolean(await models.getAuth(selected));
  } catch (error) {
    throw new DecisionError(
      "decision_provider_unavailable",
      `Authentication setup failed for ${providerName}. Check the server credentials.`,
      { cause: error },
    );
  }
  if (!configured) {
    throw new DecisionError(
      "decision_provider_unavailable",
      `No credentials configured for ${providerName}. Configure the provider credential before running decisions.`,
    );
  }
  const provider = createPiAiDecisionProvider(runtime, {
    model: selected,
    classify: (sdkModel, context, options) => models.classify(sdkModel, context, options),
  });
  return {
    model: { provider: selected.provider, api: selected.api, id: selected.id },
    provider,
  };
}
