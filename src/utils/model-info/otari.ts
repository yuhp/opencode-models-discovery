import type { ModelEnricher } from '../../core/model-enrichment'
import { createModelLimits } from '../../core/model-types'
import { openRouterCapabilities } from './openrouter'

function tokenLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function rate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function tokenCost(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const pricing = value as Record<string, unknown>
  if (pricing.unit !== undefined && pricing.unit !== 'token') return

  const input = rate(pricing.input_price_per_million)
  const output = rate(pricing.output_price_per_million)
  if (input === undefined || output === undefined) return

  const read = rate(pricing.cache_read_price_per_million)
  const write = rate(pricing.cache_write_price_per_million)
  return {
    input,
    output,
    ...(read !== undefined ? { cache_read: read } : {}),
    ...(write !== undefined ? { cache_write: write } : {}),
  }
}

export function createOtariEnricher(): ModelEnricher {
  return {
    enrich(model, { filterNonChat }) {
      // The OpenAI-compatible provider cannot call encrypted relay endpoints.
      if (model.private_only === true) return { skip: true }
      if (filterNonChat && typeof model.type === 'string' && model.type && model.type !== 'chat') {
        return { skip: true }
      }

      const result = openRouterCapabilities(model)
      const parameters = model.supported_parameters
      if (Array.isArray(parameters) && parameters.every(item => typeof item === 'string')) {
        result.toolCall = parameters.includes('tools') || parameters.includes('tool_choice')
        if (parameters.includes('reasoning')) result.reasoning = true
      }
      // A reasoning flag alone does not advertise configurable effort levels.
      if (result.reasoning && !result.variants) result.variants = {}

      const context = tokenLimit(model.context_window)
      const output = tokenLimit(model.max_output_tokens)
      if (context) result.limit = createModelLimits(context, output)
      else if (output) result.limit = { output }

      const cost = tokenCost(model.pricing)
      if (cost) result.cost = cost
      return result
    },
  }
}
