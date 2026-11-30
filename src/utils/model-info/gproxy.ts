import type {
  ModelEnricher,
  ModelEnricherDeferredContext,
  ModelEnrichmentResult,
} from '../../core/model-enrichment'
import { createModelLimits, type DiscoveredRawModel } from '../../core/model-types'
import { buildModelInfoURL } from '../../core/model-info-url'

const DEFAULT_GPROXY_TIMEOUT_MS = 5000

const SUPPORTED_MODALITIES = new Set(['text', 'audio', 'image', 'video', 'pdf'])

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function contextLimit(model?: Record<string, unknown>): number | undefined {
  const context = safeInteger(model?.context_window)
  const maxContext = safeInteger(model?.max_context_window)
  return context !== undefined && maxContext !== undefined ? Math.min(context, maxContext) : context ?? maxContext
}

function displayName(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function supportsTools(value: unknown): boolean | undefined {
  if (!Array.isArray(value)) return undefined

  let isValidList = value.length === 0
  for (const parameter of value) {
    if (parameter === 'tools' || parameter === 'tool_choice') return true
    if (typeof parameter === 'string' && parameter.trim().length > 0) isValidList = true
  }
  return isValidList ? false : undefined
}

function modalities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined

  const result = [...new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .map((item) => item === 'speech' ? 'audio' : item)
    .filter((item) => SUPPORTED_MODALITIES.has(item)))]

  return result.length > 0 ? result : undefined
}

function reasoningVariants(value: unknown): Record<string, { reasoningEffort: string }> | undefined {
  if (!Array.isArray(value)) return undefined

  const entries: Array<[string, { reasoningEffort: string }]> = []
  for (const level of value) {
    const effort = typeof level === 'string' ? level : record(level)?.effort
    if (typeof effort !== 'string') continue
    const normalized = effort.trim()
    if (normalized.length === 0) continue
    entries.push([normalized, { reasoningEffort: normalized }])
  }

  // An explicit empty list blocks fallback to another levels field but does not
  // by itself imply support; a non-empty list with no usable effort degrades to
  // no variants.
  if (value.length === 0) return {}
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function stringField(model: Record<string, unknown>, name: string): string | undefined {
  const raw = model[name]
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined
}

/**
 * Indexes one catalog response into a single lookup map. Native `models[]`
 * entries are keyed by `slug` first; the standard `data[]` rows are keyed by
 * `id` second, so a duplicated id resolves to the standard row in full. Within
 * each list the last entry wins. Only entries whose key is a known discovered
 * id are kept, so catalog-only models never surface.
 */
function indexCatalog(payload: unknown, known: ReadonlySet<string>): Map<string, Record<string, unknown>> {
  const catalog = new Map<string, Record<string, unknown>>()
  const recordValue = record(payload)
  if (!recordValue) return catalog

  for (const entry of Array.isArray(recordValue.models) ? recordValue.models : []) {
    const model = record(entry)
    if (!model) continue
    const slug = stringField(model, 'slug')
    if (slug && known.has(slug)) catalog.set(slug, model)
  }
  for (const entry of Array.isArray(recordValue.data) ? recordValue.data : []) {
    const model = record(entry)
    if (!model) continue
    const id = stringField(model, 'id')
    if (id && known.has(id)) catalog.set(id, model)
  }
  return catalog
}

/**
 * Resolves reasoning support and its advertised effort variants, consulting the
 * inline model first and the catalog entry second.
 *
 * Precedence: an inline `thinking_supported` boolean wins outright. Otherwise a
 * nonempty inline level list, or an affirmative inline `supports_reasoning` /
 * `capabilities.reasoning`, outranks the catalog `thinking_supported`. Finally,
 * nonempty selected levels can imply reasoning unless an explicit applicable
 * `false` wins.
 */
function resolveReasoning(
  model: DiscoveredRawModel,
  catalogModel: Record<string, unknown> | undefined,
): { reasoning?: boolean; variants?: Record<string, { reasoningEffort: string }> } {
  const inlineVariants = reasoningVariants(model.reasoning_levels)
    ?? reasoningVariants(model.supported_reasoning_levels)
  const variants = inlineVariants
    ?? reasoningVariants(catalogModel?.reasoning_levels)
    ?? reasoningVariants(catalogModel?.supported_reasoning_levels)

  const inlineReasoning = Object.keys(inlineVariants ?? {}).length > 0
    || model.supports_reasoning === true
    || record(model.capabilities)?.reasoning === true

  const thinkingSupported = typeof model.thinking_supported === 'boolean'
    ? model.thinking_supported
    : inlineReasoning ? true : catalogModel?.thinking_supported

  // Explicit false disables reasoning and suppresses any variants.
  if (thinkingSupported === false) return { reasoning: false }

  const supported = thinkingSupported === true || Object.keys(variants ?? {}).length > 0
  if (!supported) return {}

  // Preserve an empty variant map so the V2 mapper does not substitute default
  // efforts when reasoning is explicitly supported.
  return { reasoning: true, variants: variants ?? {} }
}

/**
 * Maps inline discovered metadata, falling back to a catalog entry fetched from
 * a configured endpoint. Inline fields always take priority; the catalog is
 * consulted only when an inline field is absent.
 */
function mapModelMetadata(
  model: DiscoveredRawModel,
  catalogModel: Record<string, unknown> | undefined,
): ModelEnrichmentResult {
  const name    = displayName(model.display_name) ?? displayName(catalogModel?.display_name)
  const context = contextLimit(model) ?? contextLimit(catalogModel)
  const output  = safeInteger(model.max_output_tokens) ?? safeInteger(catalogModel?.max_output_tokens)
  const input   = safeInteger(model.max_input_tokens) ?? safeInteger(catalogModel?.max_input_tokens)
  const limit   = createModelLimits(context, output, input)

  const inputModalities  = modalities(model.input_modalities) ?? modalities(catalogModel?.input_modalities)
  const outputModalities = modalities(model.output_modalities) ?? modalities(catalogModel?.output_modalities)
  const modalitiesResult = (inputModalities || outputModalities)
    ? {
        ...(inputModalities  ? { input: inputModalities }   : {}),
        ...(outputModalities ? { output: outputModalities } : {}),
      }
    : undefined

  const toolCall = supportsTools(model.supported_parameters) ?? supportsTools(catalogModel?.supported_parameters)

  const { reasoning, variants } = resolveReasoning(model, catalogModel)

  return {
    ...(name             ? { metadataName: name }            : {}),
    ...(limit            ? { limit }                         : {}),
    ...(modalitiesResult ? { modalities: modalitiesResult }  : {}),

    ...(toolCall        !== undefined ? { toolCall }                 : {}),
    ...(reasoning       !== undefined ? { reasoning }                : {}),
    ...(variants        !== undefined ? { variants }                 : {}),
  }
}

/**
 * Enriches Codex-channel models from the OpenAI-style model list the channel
 * already returns (e.g. `{ object: 'list', data: [{ id, ...metadata }] }`).
 *
 * No network request is made unless a `modelInfoEndpoint` is configured. When
 * configured, prepare() performs a single GET for the catalog after the provider
 * model list is known; enrich() stays synchronous, reading metadata inline from
 * the discovered model and falling back to the catalog by exact id/data[] or
 * slug/models[]. Network, HTTP, or JSON failures degrade to inline enrichment so
 * discovery always continues.
 */
export function createGproxyEnricher(options: ModelEnricherDeferredContext): ModelEnricher {
  const fetcher = options.fetcher ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_GPROXY_TIMEOUT_MS
  const { baseURL, apiKey, endpoint, logger } = options

  // No endpoint: the discovered model list already carries the metadata we need,
  // so enrich() stays synchronous with no Headers or network work.
  if (!endpoint) {
    return {
      enrich(model) {
        return mapModelMetadata(model, undefined)
      },
    }
  }

  let catalog = new Map<string, Record<string, unknown>>()

  async function loadCatalog(
    endpoint: string,
    known: ReadonlySet<string>,
  ): Promise<Map<string, Record<string, unknown>>> {
    let url: string | undefined
    try {
      url = buildModelInfoURL(baseURL, endpoint)
      const headers = new Headers({ accept: 'application/json' })
      if (apiKey) headers.set('authorization', `Bearer ${apiKey}`)
      const response = await fetcher(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        logger?.warn('Gproxy model catalog discovery failed', {
          endpoint: url,
          status: response.status,
        })
        return new Map<string, Record<string, unknown>>()
      }
      return indexCatalog(await response.json(), known)
    } catch (error) {
      logger?.warn('Gproxy model catalog discovery failed', {
        endpoint: url,
        error: error instanceof Error ? error.message : String(error),
      })
      return new Map<string, Record<string, unknown>>()
    }
  }

  return {
    async prepare(modelIds) {
      const known = new Set(modelIds.filter((id) => id.length > 0))
      if (known.size === 0) return
      catalog = await loadCatalog(endpoint, known)
    },
    enrich(model) {
      return mapModelMetadata(model, catalog.get(model.id))
    },
  }
}
