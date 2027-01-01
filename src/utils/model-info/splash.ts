import type { ModelEnricher, ModelEnrichmentResult } from '../../core/model-enrichment'

function hasUsablePositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value > 0
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

const SUPPORTED_INPUT_MODALITIES = new Set(['text', 'audio', 'image', 'video', 'pdf'])

const SUPPORTED_REASONING_TIERS: Record<string, true> = {
  none: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
}

function inputModalities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined

  const modalities = [...new Set(value
    .filter((modality): modality is string => typeof modality === 'string')
    .map((modality) => modality.trim().toLowerCase())
    .filter((modality) => SUPPORTED_INPUT_MODALITIES.has(modality)))]
  return modalities.length > 0 ? modalities : undefined
}

function reasoningVariants(reasoning: Record<string, unknown>): Record<string, { reasoningEffort: string }> | undefined {
  const variants: Record<string, { reasoningEffort: string }> = {}

  if (Array.isArray(reasoning.efforts)) {
    for (const effort of reasoning.efforts) {
      if (typeof effort !== 'string') continue
      const normalized = effort.trim().toLowerCase()
      if (!SUPPORTED_REASONING_TIERS[normalized] || variants[normalized]) continue
      variants[normalized] = { reasoningEffort: normalized }
    }
  }

  if (reasoning.off === true && !variants.none) {
    variants.none = { reasoningEffort: 'none' }
  }

  return Object.keys(variants).length > 0 ? variants : undefined
}

/**
 * Reads the inline fields Splash adds to each `/v1/models` entry.
 *
 * - `context_length` is the served context window; `max_model_len` is used
 *   only when it is absent or not a positive finite integer. Output limits
 *   stay unset: Splash's `limits` object carries request byte, image pixel,
 *   and PDF page caps rather than token limits, so it is never read.
 * - `input_modalities` is lower-cased and filtered to OpenCode modalities,
 *   defaulting to `["text"]`; `vision: true` ensures `image` is included.
 * - `reasoning.thinks` marks reasoning-capable models; recognized
 *   `reasoning.efforts` become reasoning variants, and `reasoning.off` adds
 *   a `none` variant that sends `reasoning_effort: "none"`.
 *
 * Only `data[]` entries reach the enricher; the top-level `models[]` catalog
 * is ignored so models are not duplicated. Missing fields are left unset.
 */
export function createSplashEnricher(): ModelEnricher {
  return {
    enrich(model): ModelEnrichmentResult {
      const context = hasUsablePositiveInteger(model.context_length)
        ? model.context_length
        : hasUsablePositiveInteger(model.max_model_len) ? model.max_model_len : undefined

      const vision = model.vision === true
      const declared = inputModalities(model.input_modalities)
      const input = declared ? [...declared] : ['text']
      if (vision && !input.includes('image')) input.push('image')

      const hasNonTextModality = declared !== undefined && declared.some((modality) => modality !== 'text')
      const attachment = vision || hasNonTextModality
        ? true
        : model.vision === false || (declared !== undefined && !hasNonTextModality)
          ? false
          : undefined

      const reasoning = record(model.reasoning)
      const thinks = reasoning && typeof reasoning.thinks === 'boolean' ? reasoning.thinks : undefined
      const variants = thinks === true && reasoning ? reasoningVariants(reasoning) : undefined

      return {
        ...(context !== undefined ? { limit: { context } } : {}),
        modalities: { input, output: ['text'] },
        ...(attachment !== undefined ? { attachment } : {}),
        ...(thinks !== undefined ? { reasoning: thinks } : {}),
        ...(variants ? { variants } : {}),
      }
    },
  }
}