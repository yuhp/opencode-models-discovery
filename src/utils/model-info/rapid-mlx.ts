import type { ModelEnricher, ModelEnrichmentResult } from '../../core/model-enrichment'
import { createModelLimits } from '../../core/model-types'

function hasUsableNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function capabilityTags(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value)) return undefined
  const tags = value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
  return tags.length > 0 ? new Set(tags) : undefined
}

/**
 * Reads the inline fields Rapid-MLX adds to each `/v1/models` entry.
 *
 * - `max_model_len` is the served window that fits the loaded weights and KV
 *   budget; `context_window` is the model's native window and is used only
 *   when `max_model_len` is absent.
 * - `capabilities` is a tag list: chat models carry `text`, plus `vision`
 *   and `tools` when supported. Embedding, rerank, audio, and image entries
 *   carry tags without `text` and are skipped when `filterNonChat` is enabled.
 * - A non-empty `reasoning_parser`, or `always_reasoning: true`, marks a model
 *   whose reasoning the server separates from the answer.
 *
 * Missing fields are left unset.
 */
export function createRapidMLXEnricher(): ModelEnricher {
  return {
    enrich(model, context): ModelEnrichmentResult {
      const tags = capabilityTags(model.capabilities)
      const chat = tags ? tags.has('text') : undefined
      if (context.filterNonChat && chat === false) return { skip: true }

      const window = hasUsableNumber(model.max_model_len)
        ? model.max_model_len
        : hasUsableNumber(model.context_window) ? model.context_window : undefined
      const limit = createModelLimits(window)
      const reasoning = nonEmptyString(model.reasoning_parser) || model.always_reasoning === true

      return {
        ...(limit ? { limit } : {}),
        ...(chat && tags?.has('vision') ? { modalities: { input: ['text', 'image'], output: ['text'] } } : {}),
        ...(chat ? { toolCall: tags!.has('tools') } : {}),
        ...(reasoning ? { reasoning: true } : {}),
      }
    },
  }
}
