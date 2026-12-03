import { describe, expect, it } from 'vitest'
import { createModelsDevEnricher } from '../src/utils/model-info/models-dev'

function catalog(id: string, limit: { context?: number; input?: number; output?: number }, extra: Record<string, unknown> = {}) {
  return new Map([[id, { id, limit, ...extra }]])
}

describe('models.dev model enricher', () => {
  it('prefers limits advertised by the provider over the models.dev catalog', () => {
    const enricher = createModelsDevEnricher(catalog('deepseek/deepseek-v4.1-flash', {
      context: 1_048_576,
      output: 393_216,
    }))

    const result = enricher.enrich({
      id: 'deepseek/deepseek-v4.1-flash',
      context_length: 1_000_000,
      max_completion_tokens: 384_000,
    }, { filterNonChat: true })

    expect(result.limit).toEqual({ context: 1_000_000, output: 384_000 })
  })

  it('accepts max_context_length and max_output_tokens aliases', () => {
    const enricher = createModelsDevEnricher(catalog('custom-model', {
      context: 1_000_000,
      output: 384_000,
    }))

    const result = enricher.enrich({
      id: 'custom-model',
      max_context_length: 262_144,
      max_output_tokens: 65_536,
    }, { filterNonChat: true })

    expect(result.limit).toEqual({ context: 262_144, output: 65_536 })
  })

  it('fills missing provider fields and bounds catalog input to provider context', () => {
    const enricher = createModelsDevEnricher(catalog('custom-model', {
      context: 1_000_000,
      input: 900_000,
      output: 32_000,
    }))

    const result = enricher.enrich({
      id: 'custom-model',
      context_length: 200_000,
    }, { filterNonChat: true })

    expect(result.limit).toEqual({ context: 200_000, input: 200_000, output: 32_000 })
  })

  it('keeps the models.dev context when the provider advertises output only', () => {
    const enricher = createModelsDevEnricher(catalog('custom-model', {
      context: 1_000_000,
      output: 393_216,
    }))

    const result = enricher.enrich({
      id: 'custom-model',
      max_completion_tokens: 128_000,
    }, { filterNonChat: true })

    expect(result.limit).toEqual({ context: 1_000_000, output: 128_000 })
  })

  it('ignores malformed provider limits', () => {
    const enricher = createModelsDevEnricher(catalog('custom-model', {
      context: 128_000,
      output: 16_384,
    }))

    const result = enricher.enrich({
      id: 'custom-model',
      context_length: '128000',
      max_context_length: 0,
      max_completion_tokens: Number.POSITIVE_INFINITY,
      max_output_tokens: -1,
    }, { filterNonChat: true })

    expect(result.limit).toEqual({ context: 128_000, output: 16_384 })
  })

  it('uses advertised context for models missing from the models.dev catalog', () => {
    const enricher = createModelsDevEnricher(new Map())

    const result = enricher.enrich({
      id: 'gateway-only-model',
      context_length: 64_000,
    }, { filterNonChat: true })

    expect(result.limit).toEqual({ context: 64_000, output: 32_000 })
  })

  it('clamps advertised output to the advertised context', () => {
    const enricher = createModelsDevEnricher(new Map())

    const result = enricher.enrich({
      id: 'gateway-only-model',
      context_length: 64_000,
      max_completion_tokens: 128_000,
    }, { filterNonChat: true })

    expect(result.limit).toEqual({ context: 64_000, output: 64_000 })
  })

  it('enriches a plan-specific alias through modelInfoAliases in the enrichment context', () => {
    const enricher = createModelsDevEnricher(catalog('moonshotai/kimi-k3.1-pro', {
      context: 1_048_576,
      output: 1_048_576,
    }, { name: 'Kimi K3.1 Pro', reasoning: true }))
    const context = { filterNonChat: true, modelInfoAliases: { 'k3.1-pro': 'moonshotai/kimi-k3.1-pro' } }

    const aliased = enricher.enrich({ id: 'k3.1-pro' }, context)
    expect(aliased.metadataName).toBe('Kimi K3.1 Pro')
    expect(aliased.reasoning).toBe(true)
    expect(aliased.limit).toEqual({ context: 1_048_576, output: 1_048_576 })

    const unaliased = enricher.enrich({ id: 'k3.1-pro' }, { filterNonChat: true })
    expect(unaliased.limit).toBeUndefined()
    expect(unaliased.metadataName).toBeUndefined()
  })

  it('keeps provider-advertised limits ahead of an aliased catalog entry', () => {
    const enricher = createModelsDevEnricher(catalog('moonshotai/kimi-k3.1-pro', {
      context: 1_048_576,
      output: 1_048_576,
    }))

    const result = enricher.enrich({
      id: 'k3.1-pro',
      context_length: 262_144,
    }, { filterNonChat: true, modelInfoAliases: { 'k3.1-pro': 'moonshotai/kimi-k3.1-pro' } })

    // Advertised context wins over the aliased catalog entry; catalog output is clamped to it.
    expect(result.limit).toEqual({ context: 262_144, output: 262_144 })
  })
})
