import { describe, expect, it, vi } from 'vitest'
import { createOtariEnricher } from '../src/utils/model-info/otari'
import { discoverInventory } from '../src/v2/discovery'
import { parseProviderDiscoveryOptions } from '../src/v2/provider-config'

const context = { filterNonChat: true }
const enricher = createOtariEnricher()

describe('Otari inline model metadata', () => {
  it('uses the discovery response for limits, capabilities and per-million prices', async () => {
    const provider = {
      id: 'otari',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://api.otari.ai/api/v1' },
    }
    const options = parseProviderDiscoveryOptions({
      enabled: true,
      endpoint: '/api/v1/models',
      modelInfoFormat: 'otari',
      smartModelName: true,
    })!
    const row = {
      id: 'deepseek/deepseek-v4.1-flash',
      type: 'chat',
      name: 'DeepSeek V4.1 Flash',
      context_window: 1_048_576,
      max_output_tokens: 384_000,
      pricing: {
        unit: 'token',
        input_price_per_million: 0.14,
        output_price_per_million: 0.42,
        cache_read_price_per_million: 0.0042,
        cache_write_price_per_million: 0.2,
      },
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
      supported_parameters: ['tools', 'temperature'],
      reasoning: { supported_efforts: ['low', 'high'] },
    }
    const fetcher = vi.fn(async () => Response.json({ data: [row] }))
    const inventory = await discoverInventory([provider], new Map([[provider.id, options]]), fetcher)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith('https://api.otari.ai/api/v1/models', expect.anything())
    expect(inventory.get(provider.id)?.get(row.id)).toMatchObject({
      name: row.name,
      limit: { context: 1_048_576, output: 384_000 },
      cost: [{ input: 0.14, output: 0.42, cache: { read: 0.0042, write: 0.2 } }],
      capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
      variants: [{ id: 'low' }, { id: 'high' }],
    })
  })

  it('preserves free rates and skips invalid optional fields', () => {
    expect(enricher.enrich({
      id: 'free',
      context_window: 4096,
      max_output_tokens: 8192,
      pricing: {
        input_price_per_million: 0,
        output_price_per_million: 0,
        cache_read_price_per_million: 0,
        cache_write_price_per_million: -1,
      },
    }, context)).toEqual({
      limit: { context: 4096, output: 4096 },
      cost: { input: 0, output: 0, cache_read: 0 },
    })
  })

  it.each([
    { unit: 'request', input_price_per_million: 1, output_price_per_million: 2 },
    { input_price_per_million: 1 },
    { input_price_per_million: -1, output_price_per_million: 2 },
    { input_price_per_million: 1, output_price_per_million: Infinity },
    { prompt: '0.000002', completion: '0.000003' },
  ])('ignores non-token or invalid rates and keeps the output limit', pricing => {
    expect(enricher.enrich({
      id: 'partial',
      context_window: -1,
      max_output_tokens: 8192,
      pricing,
    }, context)).toEqual({ limit: { output: 8192 } })
  })

  it('honors explicit capability lists without guessing effort levels', async () => {
    const provider = {
      id: 'otari',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://api.otari.ai/api/v1' },
    }
    const options = parseProviderDiscoveryOptions({ enabled: true, modelInfoFormat: 'otari' })!
    const data = [
      { id: 'reasoner', supported_parameters: ['reasoning', 'temperature'] },
      { id: 'always-on', reasoning: { default_enabled: true } },
      { id: 'plain', supported_parameters: [] },
      { id: 'unspecified' },
    ]
    const inventory = await discoverInventory([provider], new Map([[provider.id, options]]),
      async () => Response.json({ data }))
    const models = inventory.get(provider.id)!
    expect(models.get('reasoner')).toMatchObject({ capabilities: { tools: false }, reasoning: true, variants: [] })
    expect(models.get('always-on')).toMatchObject({ reasoning: true, variants: [] })
    expect(models.get('plain')?.capabilities.tools).toBe(false)
    expect(models.get('unspecified')?.capabilities.tools).toBe(true)
  })

  it('skips models that require an encrypted relay but keeps mixed offerings', () => {
    expect(enricher.enrich({ id: 'private', type: 'chat', private_only: true }, context)).toEqual({ skip: true })
    expect(enricher.enrich({ id: 'mixed', private_inference: [{}] }, context)).toEqual({})
  })

  it('filters known non-chat models only when requested', () => {
    const model = { id: 'voice', type: 'speech' }
    expect(enricher.enrich(model, context)).toEqual({ skip: true })
    expect(enricher.enrich(model, { filterNonChat: false })).toEqual({})
    expect(enricher.enrich({ id: 'untyped' }, context)).toEqual({})
  })
})
