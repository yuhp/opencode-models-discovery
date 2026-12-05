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

function indexRows(rows: unknown, key: 'id' | 'slug', known?: ReadonlySet<string>) {
  const index = new Map<string, Record<string, unknown>>()
  for (const entry of Array.isArray(rows) ? rows : []) {
    const model = record(entry)
    if (!model) continue
    const id = stringField(model, key)
    if (id && (!known || known.has(id))) index.set(id, model)
  }
  return index
}

function indexCatalog(payload: unknown, known: ReadonlySet<string>) {
  const body = record(payload)
  return {
    standard: indexRows(body?.data, 'id', known),
    native: indexRows(body?.models, 'slug', known),
  }
}

function readVariants(model?: Record<string, unknown>) {
  return reasoningVariants(model?.reasoning_levels) ?? reasoningVariants(model?.supported_reasoning_levels)
}

function thinkingFlag(model?: Record<string, unknown>): boolean | undefined {
  const value = model?.thinking_supported
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Prefers advertised levels from discovery over levels from the catalog.
 * An explicit empty list is authoritative, and a standard discovery row can
 * explicitly disable reasoning even when another row advertises levels.
 */
function resolveReasoning(
  model: DiscoveredRawModel,
  discoveryNative?: Record<string, unknown>,
  catalogStandard?: Record<string, unknown>,
  catalogNative?: Record<string, unknown>,
): { reasoning?: boolean; variants?: Record<string, { reasoningEffort: string }> } {
  const inlineVariants = readVariants(model)
  const nativeVariants = inlineVariants === undefined ? readVariants(discoveryNative) : undefined
  const standardVariants = readVariants(catalogStandard)
  const catalogVariants = standardVariants ?? readVariants(catalogNative)
  const variants = inlineVariants ?? nativeVariants ?? catalogVariants

  const inlineReasoning = Object.keys(inlineVariants ?? {}).length > 0
    || model.supports_reasoning === true
    || record(model.capabilities)?.reasoning === true

  const catalogThinking = thinkingFlag(catalogStandard)
    ?? ((!catalogStandard || (standardVariants === undefined && catalogVariants !== undefined))
      ? thinkingFlag(catalogNative) : undefined)
  const thinkingSupported = thinkingFlag(model)
    ?? (inlineReasoning ? true : undefined)
    ?? (inlineVariants === undefined ? thinkingFlag(discoveryNative) : undefined)
    ?? (Object.keys(nativeVariants ?? {}).length > 0 ? true : undefined)
    ?? catalogThinking

  // Explicit false disables reasoning and suppresses any variants.
  if (thinkingSupported === false) return { reasoning: false }

  const supported = thinkingSupported === true || Object.keys(variants ?? {}).length > 0
  if (!supported) return {}

  // Preserve an empty variant map so the V2 mapper does not substitute default
  // efforts when reasoning is explicitly supported.
  return { reasoning: true, variants: variants ?? {} }
}

/**
 * Maps inline metadata with optional catalog fallbacks. Only reasoning efforts
 * can fall back to the native row when a standard row is available.
 */
function mapModelMetadata(
  model: DiscoveredRawModel,
  discoveryNative?: Record<string, unknown>,
  catalogStandard?: Record<string, unknown>,
  catalogNative?: Record<string, unknown>,
): ModelEnrichmentResult {
  const catalogModel = catalogStandard ?? catalogNative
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

  const { reasoning, variants } = resolveReasoning(model, discoveryNative, catalogStandard, catalogNative)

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
 * already returns (`data[]` and, optionally, `models[]`).
 *
 * `nativeRows` carries the `models[]` entries of the original discovery
 * payload, so levels advertised outside `data[]` survive without any extra
 * request. No network request is made unless a `modelInfoEndpoint` is
 * configured. When configured, prepare() performs a single GET for the
 * catalog after the provider model list is known; enrich() stays synchronous,
 * reading metadata inline from the discovered model and falling back to the
 * catalog by exact id/data[] or slug/models[]. Network, HTTP, or JSON
 * failures degrade to inline enrichment so discovery always continues.
 */
export function createGproxyEnricher(options: ModelEnricherDeferredContext, nativeRows?: unknown): ModelEnricher {
  const fetcher = options.fetcher ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_GPROXY_TIMEOUT_MS
  const { baseURL, apiKey, endpoint, logger } = options

  const nativeBySlug = indexRows(nativeRows, 'slug')
  let catalog: ReturnType<typeof indexCatalog> | undefined

  async function loadCatalog(
    endpoint: string,
    known: ReadonlySet<string>,
  ): Promise<ReturnType<typeof indexCatalog> | undefined> {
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
        return undefined
      }
      return indexCatalog(await response.json(), known)
    } catch (error) {
      logger?.warn('Gproxy model catalog discovery failed', {
        endpoint: url,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  function enrich(model: DiscoveredRawModel): ModelEnrichmentResult {
    return mapModelMetadata(
      model,
      nativeBySlug.get(model.id),
      catalog?.standard.get(model.id),
      catalog?.native.get(model.id),
    )
  }

  if (!endpoint) return { enrich }

  return {
    enrich,
    async prepare(modelIds) {
      const known = new Set(modelIds.filter((id) => id.length > 0))
      if (known.size > 0) catalog = await loadCatalog(endpoint, known)
    },
  }
}
