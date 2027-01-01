import type { ModelEnricher, ModelEnrichmentResult } from '../../core/model-enrichment'
import { createModelLimits } from '../../core/model-types'

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

const reasoningEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** Reads 9router's inline /v1/models metadata, including combo models. */
export function create9RouterEnricher(): ModelEnricher {
  return {
    enrich(model, context): ModelEnrichmentResult {
      if (context.filterNonChat && typeof model.mode === 'string' && model.mode.length > 0 && model.mode !== 'chat') {
        return { skip: true }
      }
      const capabilities = model.capabilities && typeof model.capabilities === 'object' && !Array.isArray(model.capabilities)
        ? model.capabilities as Record<string, unknown>
        : undefined
      const contextLimit = positiveNumber(model.context_length) ?? positiveNumber(capabilities?.contextWindow)
      const outputLimit = positiveNumber(model.max_completion_tokens) ?? positiveNumber(capabilities?.maxOutput)
      const limit = createModelLimits(contextLimit, outputLimit) ?? (outputLimit !== undefined ? { output: outputLimit } : undefined)
      const input = ['text']
      const output = ['text']
      if (capabilities?.vision === true) input.push('image')
      if (capabilities?.audioInput === true) input.push('audio')
      if (capabilities?.videoInput === true) input.push('video')
      if (capabilities?.pdf === true) input.push('pdf')
      if (capabilities?.imageOutput === true) output.push('image')
      if (capabilities?.audioOutput === true) output.push('audio')

      const variants = capabilities?.reasoning === true && Array.isArray(model.thinking_levels)
        ? Object.fromEntries(model.thinking_levels
          .filter((level): level is string => typeof level === 'string' && reasoningEfforts.has(level))
          .map(level => [level, { reasoningEffort: level }]))
        : undefined

      return {
        ...(limit ? { limit } : {}),
        ...(capabilities ? { modalities: { input, output } } : {}),
        ...(typeof capabilities?.tools === 'boolean' ? { toolCall: capabilities.tools } : {}),
        ...(typeof capabilities?.reasoning === 'boolean' ? { reasoning: capabilities.reasoning } : {}),
        ...(variants && Object.keys(variants).length > 0 ? { variants } : {}),
      }
    },
  }
}
