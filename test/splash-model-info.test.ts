import { describe, expect, it, vi } from 'vitest'
import { createSplashEnricher } from '../src/utils/model-info/splash'
import { discoverInventory } from '../src/v2/discovery'
import { parseProviderDiscoveryOptions } from '../src/v2/provider-config'

const context = { filterNonChat: true }
const enricher = createSplashEnricher()

// Trimmed from a live Splash `/v1/models` response.
const splashPayload = {
  object: 'list',
  data: [
    {
      id: 'unsloth/Qwen4-35B-A3B-MLX-4bit',
      object: 'model',
      created: 0,
      owned_by: 'splash',
      max_model_len: 262144,
      context_length: 262144,
      vision: true,
      input_modalities: ['text', 'image', 'pdf'],
      limits: {
        request_bytes: 134217728,
        images: 1024,
        image_bytes: 33554432,
        image_source_pixels: 67108864,
        image_jpeg_source_pixels: 67108864,
        image_aspect: 200,
        pdf_bytes: 67108864,
        pdf_pages: 64,
      },
      reasoning: {
        thinks: true,
        efforts: ['low', 'high', 'xhigh'],
        default: 'high',
        off: true,
      },
    },
  ],
  models: [
    {
      name: 'unsloth/Qwen4-35B-A3B-MLX-4bit',
      description: 'Splash resident model',
      release_date: '',
    },
  ],
}

describe('Splash inline model metadata', () => {
  it('maps the documented Splash inline metadata', () => {
    const result = enricher.enrich(splashPayload.data[0], context)

    expect(result.limit).toEqual({ context: 262144 })
    expect(result.limit).not.toHaveProperty('input')
    expect(result.limit).not.toHaveProperty('output')
    expect(result.modalities).toEqual({ input: ['text', 'image', 'pdf'], output: ['text'] })
    expect(result.attachment).toBe(true)
    expect(result.reasoning).toBe(true)
    expect(result.variants).toEqual({
      low: { reasoningEffort: 'low' },
      high: { reasoningEffort: 'high' },
      xhigh: { reasoningEffort: 'xhigh' },
      none: { reasoningEffort: 'none' },
    })
  })

  it('uses the discovery response without a second request and ignores the top-level models catalog', async () => {
    const provider = {
      id: 'splash',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8000/v1' },
    }
    const options = parseProviderDiscoveryOptions({
      enabled: true,
      modelInfoFormat: 'splash',
    })!
    const fetcher = vi.fn(async () => Response.json(splashPayload))
    const inventory = await discoverInventory([provider], new Map([[provider.id, options]]), fetcher)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8000/v1/models', expect.anything())

    const models = inventory.get(provider.id)!
    // The top-level models[] catalog must not duplicate the data[] entries.
    expect(models.size).toBe(1)
    const model = models.get('unsloth/Qwen4-35B-A3B-MLX-4bit')!
    expect(model.limit).toEqual({ context: 262144, output: 32_000 })
    expect(model.capabilities).toEqual({ tools: true, input: ['text', 'image', 'pdf'], output: ['text'] })
    expect(model.attachment).toBe(true)
    expect(model.reasoning).toBe(true)
    expect(model.variants).toEqual([
      { id: 'low', settings: { reasoningEffort: 'low' } },
      { id: 'high', settings: { reasoningEffort: 'high' } },
      { id: 'xhigh', settings: { reasoningEffort: 'xhigh' } },
      { id: 'none', settings: { reasoningEffort: 'none' } },
    ])
  })

  it('reports text-only non-thinking models without attachments or reasoning', () => {
    expect(enricher.enrich({
      id: 'splash/text-only',
      context_length: 32_768,
      vision: false,
      input_modalities: ['text'],
      reasoning: { thinks: false },
    }, context)).toEqual({
      limit: { context: 32_768 },
      modalities: { input: ['text'], output: ['text'] },
      attachment: false,
      reasoning: false,
    })
  })

  it('falls back to max_model_len and adds image for vision models without input_modalities', () => {
    expect(enricher.enrich({
      id: 'splash/vision-only',
      max_model_len: 131_072,
      vision: true,
    }, context)).toEqual({
      limit: { context: 131_072 },
      modalities: { input: ['text', 'image'], output: ['text'] },
      attachment: true,
    })
  })

  it('never reads Splash byte, pixel, and page limits as token limits', () => {
    const result = enricher.enrich({
      id: 'splash/limits',
      context_length: 65_536,
      vision: true,
      input_modalities: ['text', 'image'],
      limits: {
        request_bytes: 134217728,
        images: 1024,
        image_bytes: 33554432,
        image_source_pixels: 67108864,
        pdf_bytes: 67108864,
        pdf_pages: 64,
      },
    }, context)

    expect(result.limit).toEqual({ context: 65_536 })
    expect(JSON.stringify(result)).not.toMatch(/134217728|33554432|67108864|1024/)
  })

  it('normalizes input modalities and keeps only supported values', () => {
    const result = enricher.enrich({
      id: 'splash/modalities',
      context_length: 8_192,
      input_modalities: ['TEXT', 'Image', 'pdf', 'speech', 'hologram'],
    }, context)

    expect(result.modalities?.input).toEqual(['text', 'image', 'pdf'])
  })

  it('marks reasoning without variants when efforts are absent', () => {
    const result = enricher.enrich({
      id: 'splash/reasoner',
      context_length: 8_192,
      reasoning: { thinks: true },
    }, context)

    expect(result.reasoning).toBe(true)
    expect(result.variants).toBeUndefined()
  })

  it('offers only the none variant when reasoning can be turned off without efforts', () => {
    const result = enricher.enrich({
      id: 'splash/off-only',
      context_length: 8_192,
      reasoning: { thinks: true, off: true },
    }, context)

    expect(result.reasoning).toBe(true)
    expect(result.variants).toEqual({ none: { reasoningEffort: 'none' } })
  })

  it('leaves missing or malformed fields unset', () => {
    expect(enricher.enrich({ id: 'plain' }, context)).toEqual({
      modalities: { input: ['text'], output: ['text'] },
    })
    expect(enricher.enrich({
      id: 'malformed',
      context_length: 0,
      max_model_len: '131072',
      vision: 'yes',
      input_modalities: 'text',
      reasoning: 'no',
    }, context)).toEqual({
      modalities: { input: ['text'], output: ['text'] },
    })
  })
})