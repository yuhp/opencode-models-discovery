import type { ModelEnricher, ModelEnrichmentResult } from '../../core/model-enrichment'
import { createModelLimits, type ModelLimitDraft } from '../../core/model-types'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function hasUsableNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function hasNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** Rows without a usable mode list are kept; missing data must not hide a model. */
function hasNonChatMode(modes: unknown): boolean {
  if (!Array.isArray(modes)) return false
  const normalized = modes
    .filter((mode): mode is string => typeof mode === 'string')
    .map(mode => mode.trim().toLowerCase())
    .filter(Boolean)
  return normalized.length > 0 && !normalized.includes('chat')
}

function inputModalities(capabilities: Record<string, unknown>): string[] | undefined {
  const input = ['text']
  if (capabilities.vision === true) input.push('image')
  if (capabilities.audio_input === true) input.push('audio')
  if (capabilities.video_input === true) input.push('video')
  if (capabilities.pdf_input === true) input.push('pdf')
  return input.length > 1 ? input : undefined
}

function structuredOutput(capabilities: Record<string, unknown>): boolean | undefined {
  const structured = capabilities.structured_output
  const schema = capabilities.response_schema
  if (structured === true || schema === true) return true
  if (typeof structured === 'boolean' || typeof schema === 'boolean') return false
  return undefined
}

/**
 * Reads GoModel's per-million-token USD rates. GoModel resolves an empty
 * currency to USD, so only an explicit non-USD currency suppresses pricing.
 * Tiers, recurring time windows, and per-image rates are not representable in
 * OpenCode's flat cost shape and are ignored.
 */
function tokenCost(pricing: unknown): Record<string, number> | undefined {
  const source = record(pricing)
  if (!source) return undefined

  const currency = typeof source.currency === 'string' ? source.currency.trim().toUpperCase() : ''
  if (currency !== '' && currency !== 'USD') return undefined

  const input = hasNonNegativeNumber(source.input_per_mtok) ? source.input_per_mtok : undefined
  const output = hasNonNegativeNumber(source.output_per_mtok) ? source.output_per_mtok : undefined
  if (input === undefined || output === undefined) return undefined

  const cacheRead = hasNonNegativeNumber(source.cached_input_per_mtok) ? source.cached_input_per_mtok : undefined
  const cacheWrite = hasNonNegativeNumber(source.cache_write_per_mtok) ? source.cache_write_per_mtok : undefined
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cache_read: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write: cacheWrite } : {}),
  }
}

/**
 * Reads the inline `metadata` block GoModel attaches to each `/v1/models`
 * entry. GoModel merges provider reports, the model catalog, and config.yaml
 * overrides before responding, so the block describes what the gateway itself
 * enforces. Top-level fields outside that block and metadata keys without an
 * OpenCode counterpart are left unset.
 */
export function createGoModelEnricher(): ModelEnricher {
  return {
    enrich(model, context): ModelEnrichmentResult {
      const metadata = record(model.metadata)
      if (!metadata) return {}
      if (context.filterNonChat && hasNonChatMode(metadata.modes)) return { skip: true }

      const capabilities = record(metadata.capabilities)
      const name = nonEmptyString(metadata.display_name)
      const contextLimit = hasUsableNumber(metadata.context_window) ? metadata.context_window : undefined
      const outputLimit = hasUsableNumber(metadata.max_output_tokens) ? metadata.max_output_tokens : undefined
      const limit: ModelLimitDraft | undefined = contextLimit !== undefined
        ? createModelLimits(contextLimit, outputLimit)
        : outputLimit !== undefined
          ? { output: outputLimit }
          : undefined
      const input = capabilities ? inputModalities(capabilities) : undefined
      const structured = capabilities ? structuredOutput(capabilities) : undefined
      const cost = tokenCost(metadata.pricing)

      return {
        ...(name ? { metadataName: name } : {}),
        ...(limit ? { limit } : {}),
        ...(input ? { modalities: { input, output: ['text'] } } : {}),
        ...(capabilities && typeof capabilities.function_calling === 'boolean'
          ? { toolCall: capabilities.function_calling }
          : {}),
        ...(structured !== undefined ? { structuredOutput: structured } : {}),
        ...(capabilities && typeof capabilities.reasoning === 'boolean'
          ? { reasoning: capabilities.reasoning }
          : {}),
        ...(cost ? { cost } : {}),
      }
    },
  }
}
