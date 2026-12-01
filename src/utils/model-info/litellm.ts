import type { LiteLLMModelInfo, LiteLLMModelInfoEntry } from '../../types'
import type { ModelEnricher, ModelEnrichmentResult } from '../../core/model-enrichment'
import { createModelLimits, type NormalizedModelLimit } from '../../core/model-types'

function hasUsableNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function modelInfoScore(modelId: string, entry: LiteLLMModelInfoEntry): number {
  const info = entry.model_info ?? {}
  const modelIdLower = modelId.toLowerCase()
  let score = 0
  if (entry.model_name === modelId) score += 8
  if (info.key === modelId) score += 6
  if (entry.litellm_params?.model === modelId) score += 4
  if (entry.litellm_params?.model?.endsWith(`/${modelId}`)) score += 2
  if (entry.model_name?.toLowerCase() === modelIdLower) score += 3
  if (info.key?.toLowerCase() === modelIdLower) score += 2
  if (entry.litellm_params?.model?.toLowerCase() === modelIdLower) score += 2
  if (entry.litellm_params?.model?.toLowerCase().endsWith(`/${modelIdLower}`)) score += 1
  if (info.mode === 'chat') score += 5
  if (hasUsableNumber(info.max_input_tokens) || hasUsableNumber(info.max_tokens)) score += 10
  if (info.supports_reasoning === true) score += 4
  return score
}

function buildModelInfoMap(entries: LiteLLMModelInfoEntry[]): Map<string, LiteLLMModelInfoEntry> {
  const result = new Map<string, LiteLLMModelInfoEntry>()

  for (const entry of entries) {
    const keys = new Set<string>()
    if (entry.model_name) keys.add(entry.model_name)
    if (entry.model_info?.key) keys.add(entry.model_info.key)
    if (entry.litellm_params?.model) {
      keys.add(entry.litellm_params.model)
      const parts = entry.litellm_params.model.split('/')
      if (parts.length > 1) keys.add(parts.slice(1).join('/'))
      keys.add(parts[parts.length - 1])
    }

    for (const key of keys) {
      for (const lookupKey of new Set([key, key.toLowerCase()])) {
        const existing = result.get(lookupKey)
        if (!existing || modelInfoScore(lookupKey, entry) > modelInfoScore(lookupKey, existing)) {
          result.set(lookupKey, entry)
        }
      }
    }
  }

  return result
}

function createReasoningVariants(info: LiteLLMModelInfo): Record<string, any> | undefined {
  if (info.supports_reasoning !== true || !info.supported_openai_params?.includes('reasoning_effort')) {
    return undefined
  }

  const variants: Record<string, any> = {}
  if (info.supports_none_reasoning_effort === true) variants.none = { reasoningEffort: 'none' }
  if (info.supports_minimal_reasoning_effort === true) variants.minimal = { reasoningEffort: 'minimal' }

  // LiteLLM does not always expose per-tier flags for widely supported efforts.
  if (info.supports_low_reasoning_effort !== false) variants.low = { reasoningEffort: 'low' }
  if (info.supports_medium_reasoning_effort !== false) variants.medium = { reasoningEffort: 'medium' }
  if (info.supports_high_reasoning_effort !== false) variants.high = { reasoningEffort: 'high' }

  if (info.supports_xhigh_reasoning_effort === true) variants.xhigh = { reasoningEffort: 'xhigh' }
  if (info.supports_max_reasoning_effort === true) variants.max = { reasoningEffort: 'max' }

  return Object.keys(variants).length > 0 ? variants : undefined
}

function getModalities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined

  const supportedModalities = new Set(['text', 'audio', 'image', 'video', 'pdf'])
  const modalities = [...new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim().toLowerCase())
    .map(item => item === 'speech' ? 'audio' : item)
    .filter(item => supportedModalities.has(item)))]
  return modalities.length > 0 ? modalities : undefined
}

function buildModalities(info: LiteLLMModelInfo): { input: string[]; output: string[] } | undefined {
  const input = getModalities(info.modalities?.input)
  const output = getModalities(info.modalities?.output)
  const inputDeclared = Array.isArray(info.modalities?.input)
  const outputDeclared = Array.isArray(info.modalities?.output)

  // A declared side that normalizes to nothing leaves no trustworthy signal: treat the whole
  // declaration as absent instead of inferring a modality the provider never confirmed.
  if ((inputDeclared && input === undefined) || (outputDeclared && output === undefined)) return undefined
  if (input || output) {
    return { input: input ?? ['text'], output: output ?? ['text'] }
  }
  // Older LiteLLM deployments do not expose modalities; derive inputs from the capability flags.
  if (info.supports_vision === true || info.supports_video_input === true) {
    return {
      input: [
        'text',
        ...(info.supports_vision === true ? ['image'] : []),
        ...(info.supports_video_input === true ? ['video'] : []),
      ],
      output: ['text'],
    }
  }
  return undefined
}

// OpenCode config models price per million tokens (cost.cache_read / cache_write are flat keys);
// LiteLLM reports per-token costs. Scaling happens inside the guard so an absurd per-token
// value can never leak an Infinity into the persisted config.
function nonNegativeCostPerMillion(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  const perMillion = value * 1_000_000
  return Number.isFinite(perMillion) ? perMillion : undefined
}

function positiveCostPerMillion(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const perMillion = value * 1_000_000
  return Number.isFinite(perMillion) ? perMillion : undefined
}

function buildCost(info: LiteLLMModelInfo): Record<string, unknown> | undefined {
  const input = nonNegativeCostPerMillion(info.input_cost_per_token)
  const output = nonNegativeCostPerMillion(info.output_cost_per_token)
  if (input === undefined || output === undefined) return undefined

  const cacheRead = positiveCostPerMillion(info.cache_read_input_token_cost)
  const cacheWrite = positiveCostPerMillion(info.cache_creation_input_token_cost)
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cache_read: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write: cacheWrite } : {}),
  }
}

function getExplicitOutputLimit(info: LiteLLMModelInfo, contextLimit: number | undefined): number | undefined {
  if (hasUsableNumber(info.max_output_tokens)) {
    return info.max_output_tokens
  }
  // LiteLLM documents max_tokens as a legacy parameter set to max_output_tokens if specified,
  // falling back to max_input_tokens otherwise. If max_tokens is strictly less than the context
  // limit, it represents an explicit output limit. If it equals or exceeds context, it is
  // a duplicate of max_input_tokens or the total context window and should be bounded to default.
  if (hasUsableNumber(info.max_tokens) && contextLimit !== undefined && info.max_tokens < contextLimit) {
    return info.max_tokens
  }
  return undefined
}

function getLiteLLMModelInfo(entry: LiteLLMModelInfoEntry | undefined): ModelEnrichmentResult {
  const info = entry?.model_info
  if (!info) return {}

  const result: {
    metadataName?: string
    modalities?: { input: string[]; output: string[] }
    limit?: NormalizedModelLimit
    reasoning?: boolean
    variants?: Record<string, any>
    cost?: Record<string, unknown>
    toolCall?: boolean
    temperature?: boolean
  } = {}

  const displayName = info.display_name
  if (typeof displayName === 'string' && displayName.trim().length > 0) result.metadataName = displayName

  const modalities = buildModalities(info)
  if (modalities) {
    result.modalities = modalities
  }

  const contextLimit = hasUsableNumber(info.max_input_tokens)
    ? info.max_input_tokens
    : (hasUsableNumber(info.max_tokens) ? info.max_tokens : undefined)
  const inputLimit = hasUsableNumber(info.max_input_tokens) ? info.max_input_tokens : undefined
  const explicitOutput = getExplicitOutputLimit(info, contextLimit)
  const limits = createModelLimits(contextLimit, explicitOutput, inputLimit)
  if (limits) {
    result.limit = limits
  }

  if (info.supports_reasoning === true) {
    result.reasoning = true
  }

  const variants = createReasoningVariants(info)
  if (variants) {
    result.variants = variants
  }

  const cost = buildCost(info)
  if (cost) {
    result.cost = cost
  }

  if (typeof info.supports_function_calling === 'boolean') {
    result.toolCall = info.supports_function_calling
  }

  // An empty list means "params undeclared", not "no params supported" — leave temperature alone.
  if (Array.isArray(info.supported_openai_params) && info.supported_openai_params.length > 0) {
    result.temperature = info.supported_openai_params.includes('temperature')
  }

  return result
}

function getModelInfo(modelInfoById: Map<string, LiteLLMModelInfoEntry>, modelId: string): LiteLLMModelInfoEntry | undefined {
  return modelInfoById.get(modelId) ?? modelInfoById.get(modelId.toLowerCase())
}

export function createLiteLLMModelInfoLookup(
  data: unknown,
): (modelId: string) => LiteLLMModelInfoEntry | undefined {
  const response = data as { data?: LiteLLMModelInfoEntry[] } | undefined
  const modelInfoById = buildModelInfoMap(Array.isArray(response?.data) ? response.data : [])
  return (modelId) => getModelInfo(modelInfoById, modelId)
}

export function createLiteLLMEnricher(
  data: unknown,
): ModelEnricher {
  const response = data as { data?: LiteLLMModelInfoEntry[] } | undefined
  const modelInfoById = buildModelInfoMap(Array.isArray(response?.data) ? response.data : [])

  return {
    enrich(model, context) {
      const entry = getModelInfo(modelInfoById, model.id)
      const mode = entry?.model_info?.mode
      if (context.filterNonChat && typeof mode === 'string' && mode.length > 0 && mode !== 'chat') {
        return { skip: true }
      }
      return getLiteLLMModelInfo(entry)
    },
  }
}
