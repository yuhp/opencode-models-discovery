import { ModelInfoFormat } from '../types/plugin-config'
import { createDeferredModelEnricher, createModelEnricher, isSupportedModelInfoFormat, type ModelEnricher } from '../utils/model-info/index'
import { fetchModelsDevData, DEFAULT_MODELS_DEV_URL } from '../utils/models-dev-fetcher'
import { buildModelInfoURL, isSameOrigin } from './model-info-url'
import type { ModelEnrichmentResult } from './model-enrichment'

export { buildModelInfoURL } from './model-info-url'

export const DEFAULT_LITELLM_ENDPOINT = '/v1/model/info'
export const DEFAULT_LMSTUDIO_ENDPOINT = '/api/v1/models'
export const DEFAULT_LOCALAI_ENDPOINT = '/v1/models/capabilities'
export const DEFAULT_ENRICHER_TIMEOUT_MS = 5000

const INLINE_MODEL_INFO_FORMATS = new Set<ModelInfoFormat>([
  ModelInfoFormat.Bifrost,
  ModelInfoFormat.VLLM,
  ModelInfoFormat.LlamaSwap,
  ModelInfoFormat.OmniRoute,
  ModelInfoFormat.NineRouter,
  ModelInfoFormat.OpenRouter,
  ModelInfoFormat.Otari,
  ModelInfoFormat.GoModel,
  ModelInfoFormat.RapidMLX,
])

export interface ModelInfoResolutionOptions {
  readonly format?: ModelInfoFormat | string
  readonly endpoint?: string
  readonly filterNonChat?: boolean
  readonly timeoutMs?: number
}

export interface ModelInfoResolverLogger {
  warn(message: string, context?: Record<string, unknown>): void
  info?(message: string, context?: Record<string, unknown>): void
}

export interface ModelInfoResolverContext {
  readonly baseURL: string
  readonly modelsDevData?: typeof fetchModelsDevData
  readonly apiKey?: string
  readonly providerName?: string
  readonly fetcher?: typeof fetch
  readonly logger?: ModelInfoResolverLogger
}

export function resolveCachedModelInfoEnricher(
  format: ModelInfoFormat | undefined,
  enrichments: Readonly<Record<string, ModelEnrichmentResult>>,
): ModelEnricher {
  // Inline formats only need the raw row, so apply the current parser and filters
  // even when the stored enrichment predates them or the row was previously excluded.
  const inlineEnricher = format !== undefined && INLINE_MODEL_INFO_FORMATS.has(format)
    ? createModelEnricher(format, null)
    : undefined
  return inlineEnricher ?? {
    enrich(model) {
      return enrichments[model.id] ?? {}
    },
  }
}

/**
 * Shared model-info enricher resolution across V1 and V2 adapters.
 * Dispatches to static indexes, inline/local formats, or remote provider endpoints.
 */
export async function resolveModelInfoEnricher(
  context: ModelInfoResolverContext,
  options: ModelInfoResolutionOptions,
): Promise<ModelEnricher | undefined> {
  const rawFormat = options.format
  if (!rawFormat) return undefined

  const format = rawFormat as ModelInfoFormat
  if (!isSupportedModelInfoFormat(format)) {
    context.logger?.warn('Unsupported provider model info format', {
      provider: context.providerName,
      format: rawFormat,
    })
    return undefined
  }

  const filterNonChat = options.filterNonChat !== false

  if (format === ModelInfoFormat.ModelsDev || format === ModelInfoFormat.AIProxy) {
    const endpoint = options.endpoint ?? DEFAULT_MODELS_DEV_URL
    const data = await (context.modelsDevData ?? fetchModelsDevData)(endpoint)
    const enricher = createModelEnricher(format, data, { filterNonChat })
    context.logger?.info?.('Loaded models.dev data', {
      provider: context.providerName,
      endpoint,
      count: data.size,
    })
    return enricher
  }

  if (INLINE_MODEL_INFO_FORMATS.has(format)) {
    return createModelEnricher(format, null)
  }

  let deferredApiKey = context.apiKey
  if (options.endpoint) {
    try {
      deferredApiKey = isSameOrigin(context.baseURL, buildModelInfoURL(context.baseURL, options.endpoint))
        ? context.apiKey
        : undefined
    } catch {
      deferredApiKey = undefined
    }
  }
  try {
    const deferred = createDeferredModelEnricher(format, {
      baseURL: context.baseURL,
      apiKey: deferredApiKey,
      endpoint: options.endpoint,
      timeoutMs: options.timeoutMs ?? DEFAULT_ENRICHER_TIMEOUT_MS,
      fetcher: context.fetcher,
      logger: context.logger,
    }, context.modelsDevData)
    if (deferred) return deferred
  } catch (error) {
    context.logger?.warn('Provider model info discovery failed', {
      provider: context.providerName,
      baseURL: context.baseURL,
      endpoint: options.endpoint,
      format,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }

  if (
    format === ModelInfoFormat.LiteLLM ||
    format === ModelInfoFormat.LiteLLMInline ||
    format === ModelInfoFormat.LMStudio ||
    format === ModelInfoFormat.LocalAI
  ) {
    const defaultEndpoint = format === ModelInfoFormat.LiteLLM || format === ModelInfoFormat.LiteLLMInline
      ? DEFAULT_LITELLM_ENDPOINT
      : format === ModelInfoFormat.LMStudio
        ? DEFAULT_LMSTUDIO_ENDPOINT
        : DEFAULT_LOCALAI_ENDPOINT
    const targetEndpoint = options.endpoint ?? defaultEndpoint

    const fetcher = context.fetcher ?? globalThis.fetch
    const timeoutMs = options.timeoutMs ?? DEFAULT_ENRICHER_TIMEOUT_MS

    try {
      const infoUrl = buildModelInfoURL(context.baseURL, targetEndpoint)
      const headers = new Headers({ accept: 'application/json' })
      if (context.apiKey && isSameOrigin(context.baseURL, infoUrl)) {
        headers.set('authorization', `Bearer ${context.apiKey}`)
      }

      const res = await fetcher(infoUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.ok) {
        const data = await res.json()
        return createModelEnricher(format, data, { filterNonChat })
      }
      context.logger?.warn('Provider model info discovery failed', {
        provider: context.providerName,
        baseURL: context.baseURL,
        endpoint: targetEndpoint,
        format,
        status: res.status,
      })
      return undefined
    } catch (error) {
      context.logger?.warn('Provider model info discovery failed', {
        provider: context.providerName,
        baseURL: context.baseURL,
        endpoint: targetEndpoint,
        format,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  return undefined
}
