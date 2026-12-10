import type { ModelEnricher, ModelEnricherDeferredContext, ModelEnrichmentResult } from '../../core/model-enrichment'
import { createModelLimits, type ModelLimitDraft } from '../../core/model-types'
import { buildModelInfoURL } from '../../core/model-info-url'
import { fetchModelsDevData } from '../models-dev-fetcher'
import { createModelsDevEnricher } from './models-dev'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function indexCatalog(payload: unknown, modelIds: readonly string[]) {
  const models = record(payload)?.models
  const index = new Map<string, Record<string, unknown> | undefined>()
  if (!Array.isArray(models)) return index

  const known = new Set(modelIds)
  for (const value of models) {
    const model = record(value)
    const slug = model?.slug
    if (typeof slug !== 'string' || !known.has(slug)) continue
    // A repeated slug does not identify a unique catalog row.
    index.set(slug, index.has(slug) ? undefined : model)
  }
  return index
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function mergeLimits(declared: ModelLimitDraft, row?: Record<string, unknown>): ModelLimitDraft | undefined {
  const context = tokenCount(row?.context_window) ?? tokenCount(row?.max_context_window) ?? tokenCount(declared.context)
  const input = tokenCount(declared.input)
  const output = tokenCount(row?.max_tokens) ?? tokenCount(declared.output)
  if (context !== undefined) return createModelLimits(context, output, input)
  if (input === undefined && output === undefined) return undefined

  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
  }
}

function isUltraTargetEffort(effort: string): boolean {
  return effort !== 'ultra' && effort !== 'persistent'
}

function resolveUltraEffort(efforts: readonly string[], override: unknown): string {
  if (typeof override === 'string' && isUltraTargetEffort(override) && efforts.includes(override)) return override
  if (efforts.includes('max')) return 'max'
  return efforts.filter(isUltraTargetEffort).at(-1) ?? 'medium'
}

function reasoningMetadata(row?: Record<string, unknown>): Pick<ModelEnrichmentResult, 'reasoning' | 'variants'> {
  if (row?.thinking_supported === false) return { reasoning: false }

  const support = row?.thinking_supported === true ? { reasoning: true } : {}
  const levels = row?.supported_reasoning_levels
  if (!Array.isArray(levels)) return support
  if (levels.length === 0) return { ...support, variants: {} }

  const efforts = levels.flatMap((level) => {
    const effort = record(level)?.effort
    return typeof effort === 'string' && effort.trim() ? [effort.trim()] : []
  })
  if (efforts.length === 0) return support

  // Match the Codex client's wire value while retaining its menu label.
  const ultra = resolveUltraEffort(efforts, row?.multi_agent_reasoning_effort)
  const variants = Object.fromEntries(efforts.map((effort) => {
    const requestEffort = effort === 'ultra' ? ultra : effort
    return [effort, { reasoningEffort: requestEffort === 'persistent' ? 'disabled' : requestEffort }]
  }))
  return { reasoning: true, variants }
}

export function createCLIProxyAPIEnricher(
  { baseURL, apiKey, endpoint, logger, fetcher = globalThis.fetch, timeoutMs = 5000 }: ModelEnricherDeferredContext,
  modelsDevData = fetchModelsDevData,
): ModelEnricher {
  let catalog: ReturnType<typeof indexCatalog> | undefined
  let modelsDev = createModelsDevEnricher(undefined)

  async function loadCatalog(endpoint: string, modelIds: readonly string[]) {
    try {
      const url = new URL(buildModelInfoURL(baseURL, endpoint))
      if (url.origin !== new URL(baseURL).origin || !url.searchParams.get('client_version')?.trim()) {
        logger?.warn('CLIProxyAPI model catalog requires a same-origin modelInfoEndpoint with client_version')
        return undefined
      }

      const headers = new Headers({ accept: 'application/json' })
      if (apiKey) headers.set('authorization', 'Bearer ' + apiKey)

      const response = await fetcher(url.toString(), {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        logger?.warn('CLIProxyAPI model catalog discovery failed', { endpoint, status: response.status })
        return undefined
      }
      return indexCatalog(await response.json(), modelIds)
    } catch (error) {
      logger?.warn('CLIProxyAPI model catalog discovery failed', {
        endpoint,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  return {
    async prepare(modelIds) {
      if (modelIds.length === 0) return
      const [reference, providerCatalog] = await Promise.all([
        modelsDevData(),
        endpoint ? loadCatalog(endpoint, modelIds) : undefined,
      ])
      catalog = providerCatalog
      modelsDev = createModelsDevEnricher(reference, (model, declared) => mergeLimits(declared, catalog?.get(model.id)))
    },
    enrich(model, context) {
      const base = modelsDev.enrich(model, context)
      return { ...base, ...reasoningMetadata(catalog?.get(model.id)) }
    },
  }
}
