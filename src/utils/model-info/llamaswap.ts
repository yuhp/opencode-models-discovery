import type { ModelEnricher } from '../../core/model-enrichment'
import { createModelLimits } from '../../core/model-types'

function hasUsableNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function hasNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function getModalities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined

  const supportedModalities = new Set(['text', 'audio', 'image', 'video', 'pdf'])
  const modalities = [...new Set(value
    .filter((modality): modality is string => typeof modality === 'string')
    .map((modality) => modality.trim().toLowerCase())
    .filter((modality) => supportedModalities.has(modality)))]
  return modalities.length > 0 ? modalities : undefined
}

function getLlamaSwapMetadata(rawModel: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return getRecord(getRecord(rawModel?.meta)?.llamaswap)
}

/**
 * Resolves the effective context window from the inline declarations.
 *
 * llama.cpp reports the model's trained maximum in `context_length`, while
 * `meta.n_ctx` carries the configured runtime context (present on loaded
 * models only). llama-swap may cap the context below either declaration.
 * The effective window can never exceed the smallest positive declaration,
 * so the minimum of all usable values is used; a single declaration is used
 * when only one is present.
 */
function resolveContextLength(...declarations: unknown[]): number | undefined {
  const declared = declarations.filter(hasUsableNumber)
  return declared.length > 0 ? Math.min(...declared) : undefined
}

const REASONING_EFFORT_KEY = 'reasoningEffort'

/**
 * Builds reasoning-effort variants from a llama-swap `metadata.reasoning`
 * block (passed through under `meta.llamaswap.reasoning`).
 *
 * A present `supported: false` disables reasoning and suppresses variants.
 * Otherwise the advertised `efforts` list becomes one variant per level.
 * llama-swap efforts are a config-defined whitelist, so they are preserved
 * verbatim (mirroring the gproxy enricher) instead of being filtered
 * against the shared effort set; only non-string entries are dropped.
 * A missing, malformed, or empty `efforts` list yields no variants — the
 * mapper's generated low/medium/high fallback can still apply when the
 * model is otherwise marked as reasoning.
 */
function reasoningVariants(value: unknown): {
  reasoning: boolean
  variants?: Record<string, { reasoningEffort: string }>
} | undefined {
  const reasoning = getRecord(value)
  if (!reasoning) return undefined

  if (reasoning.supported === false) return { reasoning: false }

  if (!Array.isArray(reasoning.efforts)) return undefined

  const variants: Record<string, { reasoningEffort: string }> = {}
  for (const effort of reasoning.efforts) {
    if (typeof effort !== 'string') continue
    const normalized = effort.trim().toLowerCase()
    if (normalized.length === 0) continue
    variants[normalized] = { [REASONING_EFFORT_KEY]: normalized }
  }

  return Object.keys(variants).length > 0 ? { reasoning: true, variants } : undefined
}

export function createLlamaSwapEnricher(_data: unknown): ModelEnricher {
  return {
    enrich(model) {
      const meta = getRecord(model.meta)
      const llamaSwapMetadata = getLlamaSwapMetadata(model)
      const context = resolveContextLength(model.context_length, meta?.n_ctx)
      const result: any = {}
      const name = model.name
      if (typeof name === 'string' && name.trim().length > 0) result.metadataName = name.trim()
      if (context) {
        const input = hasUsableNumber(llamaSwapMetadata?.max_input_tokens)
          ? llamaSwapMetadata.max_input_tokens
          : undefined
        const output = hasNonNegativeNumber(llamaSwapMetadata?.max_output_tokens)
          ? llamaSwapMetadata.max_output_tokens
          : undefined
        result.limit = createModelLimits(context, output, input)
      }

      const architecture = getRecord(model.architecture)
      const inputModalities = getModalities(architecture?.input_modalities)
      const outputModalities = getModalities(architecture?.output_modalities)
      if (inputModalities || outputModalities) {
        result.modalities = {
          ...(inputModalities ? { input: inputModalities } : {}),
          ...(outputModalities ? { output: outputModalities } : {}),
        }
      }

      const capabilities = getRecord(model.capabilities)
      const supportedParameters = Array.isArray(model.supported_parameters)
        ? model.supported_parameters
        : []
      if (capabilities?.function_calling === true || supportedParameters.includes('tools')) {
        result.toolCall = true
      }

      const reasoning = reasoningVariants(llamaSwapMetadata?.reasoning)
      if (reasoning) {
        result.reasoning = reasoning.reasoning
        if (reasoning.variants) result.variants = reasoning.variants
      }
      return result
    },
  }
}
