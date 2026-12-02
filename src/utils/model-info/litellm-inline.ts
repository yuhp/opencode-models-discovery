import type { ModelEnricher, ModelEnrichmentResult } from '../../core/model-enrichment'
import { createModelLimits } from '../../core/model-types'
import { createLiteLLMEnricher, createLiteLLMModelInfoLookup } from './litellm'

function hasUsableNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Combines the two listings a LiteLLM proxy exposes:
 *
 * - `/v1/models` carries the discovery inventory plus inline `mode`,
 *   `max_input_tokens`, and `max_output_tokens`, but no modalities;
 * - `/v1/model/info` carries the capability flags (`supports_vision`,
 *   `supports_reasoning`, `supports_function_calling`) and often a `mode`
 *   that the inventory entry omits.
 *
 * Inline values win because they describe the deployment the caller actually
 * talks to, while `/v1/model/info` supplies what the inventory leaves out.
 */
export function createLiteLLMInlineEnricher(data: unknown): ModelEnricher {
  const base = createLiteLLMEnricher(data)
  const lookup = createLiteLLMModelInfoLookup(data)

  return {
    enrich(model, context) {
      const entry = lookup(model.id)

      if (context.filterNonChat) {
        const mode = nonEmptyString(model.mode) ?? nonEmptyString(entry?.model_info?.mode)
        if (mode && mode !== 'chat') return { skip: true }
      }

      const result: ModelEnrichmentResult = base.enrich(model, { filterNonChat: false })

      const inlineContext = hasUsableNumber(model.max_input_tokens) ? model.max_input_tokens : undefined
      const inlineOutput = hasUsableNumber(model.max_output_tokens) ? model.max_output_tokens : undefined
      const outputLimit = inlineOutput ?? result.limit?.output
      const inlineLimits = inlineContext !== undefined
        ? createModelLimits(inlineContext, outputLimit, inlineContext)
        : undefined

      return inlineLimits ? { ...result, limit: inlineLimits } : result
    },
  }
}
