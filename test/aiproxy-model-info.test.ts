import { describe, expect, it } from 'vitest'
import { createAIProxyEnricher } from '../src/utils/model-info/aiproxy'

describe('native AIProxy model enricher', () => {
  it('overlays inline pricing, token limits, and supported reasoning efforts', () => {
    const enricher = createAIProxyEnricher(new Map([['gpt-6-luna', {
      id: 'gpt-6-luna',
      name: 'GPT-6 Luna',
      reasoning: true,
      limit: { context: 1_050_000, input: 900_000, output: 32_000 },
    }]]))
    const result = enricher.enrich({
      id: 'gpt-6-luna',
      limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 },
      pricing: { input_per_1m_usd: 0.1, output_per_1m_usd: 0.5, cache_read_per_1m_usd: 0.01 },
      capabilities: { reasoning: true, effort_tiers: ['low', 'medium', 'high', 'xhigh', 'max'] },
    }, { filterNonChat: true })

    expect(result).toEqual({
      metadataName: 'GPT-6 Luna',
      limit: { context: 1_050_000, input: 922_000, output: 128_000 },
      cost: { input: 0.1, output: 0.5, cache_read: 0.01 },
      reasoning: true,
      variants: {
        low: { reasoningEffort: 'low' },
        medium: { reasoningEffort: 'medium' },
        high: { reasoningEffort: 'high' },
        xhigh: { reasoningEffort: 'xhigh' },
        max: { reasoningEffort: 'max' },
      },
    })
  })

  it('preserves zero prices and ignores malformed inline metadata', () => {
    const enricher = createAIProxyEnricher(new Map([['custom-model', {
      id: 'custom-model',
      limit: { context: 32_000, output: 4_000 },
      cost: { input: 2, output: 3 },
    }]]))
    const result = enricher.enrich({
      id: 'custom-model',
      limits: { max_input_tokens: '32000', max_output_tokens: Number.POSITIVE_INFINITY },
      pricing: { input_per_1m_usd: 0, output_per_1m_usd: 'unknown', cache_read_per_1m_usd: -1 },
      capabilities: { reasoning: true, effort_tiers: ['xhigh', 'ultra', 1] },
    }, { filterNonChat: true })

    expect(result).toEqual({
      limit: { context: 32_000, output: 4_000 },
      cost: { input: 0 },
      reasoning: true,
      variants: { xhigh: { reasoningEffort: 'xhigh' } },
    })
  })

  it('leaves absent metadata unset', () => {
    expect(createAIProxyEnricher(null).enrich({
      id: 'unknown-model',
      limits: 'invalid',
      pricing: null,
      capabilities: { effort_tiers: ['unsupported'] },
    }, { filterNonChat: true })).toEqual({ variants: {} })
  })

  it('keeps provider-advertised limits as the base that inline limits overlay', () => {
    const enricher = createAIProxyEnricher(new Map([['gpt-6-luna', {
      id: 'gpt-6-luna',
      limit: { context: 1_050_000, output: 32_000 },
    }]]))

    const result = enricher.enrich({
      id: 'gpt-6-luna',
      context_length: 272_000,
      max_completion_tokens: 128_000,
      limits: { max_input_tokens: 500_000, max_output_tokens: 64_000 },
    }, { filterNonChat: true })

    expect(result.limit).toEqual({ context: 272_000, input: 272_000, output: 64_000 })
  })

  it('resolves plan-specific ids through modelInfoAliases in the enrichment context', () => {
    const enricher = createAIProxyEnricher(new Map([['moonshotai/kimi-k3.1-pro', {
      id: 'moonshotai/kimi-k3.1-pro',
      name: 'Kimi K3.1 Pro',
      reasoning: true,
      limit: { context: 1_048_576, output: 1_048_576 },
    }]]))
    const context = { filterNonChat: true, modelInfoAliases: { 'k3.1-pro': 'moonshotai/kimi-k3.1-pro' } }

    const aliased = enricher.enrich({ id: 'k3.1-pro', limits: { max_output_tokens: 65_536 } }, context)
    expect(aliased.metadataName).toBe('Kimi K3.1 Pro')
    expect(aliased.reasoning).toBe(true)
    // Inline AIProxy output overlays the aliased catalog entry.
    expect(aliased.limit).toEqual({ context: 1_048_576, output: 65_536 })

    const unaliased = enricher.enrich({ id: 'k3.1-pro' }, { filterNonChat: true })
    expect(unaliased.metadataName).toBeUndefined()
  })
})
