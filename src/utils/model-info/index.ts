import { createBifrostEnricher } from './bifrost'
import { createLiteLLMEnricher } from './litellm'
import { createLMStudioEnricher } from './lmstudio'
import { createLlamaSwapEnricher } from './llamaswap'
import { createModelsDevEnricher } from './models-dev'
import { createOmniRouteEnricher } from './omniroute'
import { create9RouterEnricher } from './9router'
import { createVLLMEnricher } from './vllm'
import { createAIProxyEnricher } from './aiproxy'
import { createOpenRouterEnricher } from './openrouter'
import { createOtariEnricher } from './otari'
import { createOllamaEnricher } from './ollama'
import { createGproxyEnricher } from './gproxy'
import { createGoModelEnricher } from './gomodel'
import { createLocalAIEnricher } from './localai'
import { createRapidMLXEnricher } from './rapid-mlx'
import { createLiteLLMInlineEnricher } from './litellm-inline'
import { createCLIProxyAPIEnricher } from './cliproxyapi'
import type { fetchModelsDevData } from '../models-dev-fetcher'
import { ModelInfoFormat } from '../../types/plugin-config'
import type { ModelEnricher, ModelEnricherDeferredContext, ModelEnrichmentContext } from '../../core/model-enrichment'

type ModelEnricherFactory = (data: unknown, options?: ModelEnrichmentContext) => ModelEnricher
type DeferredModelEnricherFactory = (
  context: ModelEnricherDeferredContext,
  modelsDevData?: typeof fetchModelsDevData,
) => ModelEnricher

const MODEL_ENRICHERS: Partial<Record<ModelInfoFormat, ModelEnricherFactory>> = {
  [ModelInfoFormat.ModelsDev]: (data) => createModelsDevEnricher(data),
  [ModelInfoFormat.Bifrost]: (data) => createBifrostEnricher(data),
  [ModelInfoFormat.VLLM]: (data) => createVLLMEnricher(data),
  [ModelInfoFormat.LlamaSwap]: (data) => createLlamaSwapEnricher(data),
  [ModelInfoFormat.OmniRoute]: (data) => createOmniRouteEnricher(data),
  [ModelInfoFormat.NineRouter]: () => create9RouterEnricher(),
  [ModelInfoFormat.LMStudio]: (data) => createLMStudioEnricher(data),
  [ModelInfoFormat.LiteLLM]: (data) => createLiteLLMEnricher(data),
  [ModelInfoFormat.LiteLLMInline]: (data) => createLiteLLMInlineEnricher(data),
  [ModelInfoFormat.AIProxy]: (data) => createAIProxyEnricher(data),
  [ModelInfoFormat.OpenRouter]: (data) => createOpenRouterEnricher(data),
  [ModelInfoFormat.Otari]: () => createOtariEnricher(),
  [ModelInfoFormat.GoModel]: () => createGoModelEnricher(),
  [ModelInfoFormat.LocalAI]: (data) => createLocalAIEnricher(data),
  [ModelInfoFormat.RapidMLX]: () => createRapidMLXEnricher(),
}

/**
 * Formats whose metadata requires a second metadata request after the probe
 * list is known. Their factories only bind request context; network work
 * happens later in ModelEnricher.prepare(). prepare() may issue a single
 * request for the whole list rather than one per model.
 */
const DEFERRED_MODEL_ENRICHERS: Partial<Record<ModelInfoFormat, DeferredModelEnricherFactory>> = {
  [ModelInfoFormat.Ollama]: (context) => createOllamaEnricher(context),
  [ModelInfoFormat.Gproxy]: (context) => createGproxyEnricher(context),
  [ModelInfoFormat.CLIProxyAPI]: createCLIProxyAPIEnricher,
}

/** Creates the neutral contract used by the shared discovery pipeline. */
export function createModelEnricher(
  format: ModelInfoFormat,
  data: unknown,
  options?: ModelEnrichmentContext,
): ModelEnricher | undefined {
  return MODEL_ENRICHERS[format]?.(data, options)
}

/** Creates a request-bound enricher whose hydration runs in prepare(). */
export function createDeferredModelEnricher(
  format: ModelInfoFormat,
  context: ModelEnricherDeferredContext,
  modelsDevData?: typeof fetchModelsDevData,
): ModelEnricher | undefined {
  return DEFERRED_MODEL_ENRICHERS[format]?.(context, modelsDevData)
}

export function isSupportedModelInfoFormat(format: ModelInfoFormat): boolean {
  return MODEL_ENRICHERS[format] !== undefined || DEFERRED_MODEL_ENRICHERS[format] !== undefined
}

export { createModelsDevEnricher } from './models-dev'
export type { ModelEnricher, ModelEnrichmentContext, ModelEnrichmentResult } from '../../core/model-enrichment'
