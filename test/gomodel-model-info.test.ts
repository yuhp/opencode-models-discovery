import { describe, expect, it, vi } from 'vitest'
import { createGoModelEnricher } from '../src/utils/model-info/gomodel'
import { discoverInventory } from '../src/v2/discovery'
import { parseProviderDiscoveryOptions } from '../src/v2/provider-config'

const context = { filterNonChat: true }
const enricher = createGoModelEnricher()

describe('GoModel inline model metadata', () => {
  it('uses the discovery response for limits, capabilities, pricing, and display name', async () => {
    const provider = {
      id: 'gomodel',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8080/v1' },
    }
    const options = parseProviderDiscoveryOptions({
      enabled: true,
      modelInfoFormat: 'gomodel',
      smartModelName: true,
    })!
    const row = {
      id: 'vendor/demo-model',
      object: 'model',
      owned_by: 'vllm',
      created: 1797844413,
      max_model_len: 300_000,
      metadata: {
        display_name: 'Demo Model',
        description: 'Official release of Demo Model with enhanced agentic capabilities.',
        modes: ['chat'],
        categories: ['text_generation'],
        context_window: 300_000,
        max_output_tokens: 393_216,
        capabilities: {
          function_calling: true,
          parallel_function_calling: true,
          prompt_caching: true,
          reasoning: true,
          response_schema: true,
          system_messages: true,
          tool_choice: true,
          vision: true,
          web_search: true,
        },
        rankings: {
          chatbot_arena: { elo: 1426, rank: 17, as_of: '2026-08-17' },
        },
        pricing: {
          currency: 'USD',
          input_per_mtok: 0.3,
          output_per_mtok: 1.2,
          cached_input_per_mtok: 0.006,
          cache_write_per_mtok: 0,
        },
        pricing_sources: {
          input_per_mtok: 'model_registry',
          output_per_mtok: 'model_registry',
        },
      },
    }
    const fetcher = vi.fn(async () => Response.json({ object: 'list', data: [row] }))
    const inventory = await discoverInventory([provider], new Map([[provider.id, options]]), fetcher)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8080/v1/models', expect.anything())
    const model = inventory.get(provider.id)?.get(row.id)!
    expect(model.name).toBe('Demo Model')
    expect(model.limit).toEqual({ context: 300_000, output: 300_000 })
    expect(model.cost).toEqual([{ input: 0.3, output: 1.2, cache: { read: 0.006, write: 0 } }])
    expect(model.capabilities).toEqual({ tools: true, input: ['text', 'image'], output: ['text'] })
    expect(model.reasoning).toBe(true)
    expect(model.variants?.map(variant => variant.id)).toEqual(['low', 'medium', 'high'])
  })

  it('reads only the metadata block and ignores top-level compatibility fields', () => {
    expect(enricher.enrich({
      id: 'vendor/unknown-model',
      max_model_len: 0,
    }, context)).toEqual({})

    expect(enricher.enrich({
      id: 'top-level-only',
      max_model_len: 8_192,
      context_window: 4_096,
      max_output_tokens: 1_024,
      capabilities: { vision: true },
      pricing: { currency: 'USD', input_per_mtok: 1, output_per_mtok: 2 },
    }, context)).toEqual({})
  })

  it('uses the default output limit when only the context window is known', () => {
    expect(enricher.enrich({
      id: 'vendor/context-only',
      metadata: { context_window: 200_000 },
    }, context)).toEqual({
      limit: { context: 200_000, output: 32_000 },
    })
  })

  it('keeps an output-only limit when context is absent', () => {
    expect(enricher.enrich({
      id: 'output-only',
      metadata: { max_output_tokens: 8_192 },
    }, context)).toEqual({
      limit: { output: 8_192 },
    })
  })

  it('maps multimodal inputs, tools, structured output, and reasoning booleans', () => {
    expect(enricher.enrich({
      id: 'multimodal',
      metadata: {
        capabilities: {
          vision: true,
          audio_input: true,
          video_input: true,
          pdf_input: true,
          function_calling: true,
          response_schema: true,
          reasoning: true,
        },
      },
    }, context)).toEqual({
      modalities: { input: ['text', 'image', 'audio', 'video', 'pdf'], output: ['text'] },
      toolCall: true,
      structuredOutput: true,
      reasoning: true,
    })

    expect(enricher.enrich({
      id: 'explicit-false',
      metadata: {
        capabilities: {
          function_calling: false,
          structured_output: false,
          reasoning: false,
        },
      },
    }, context)).toEqual({
      toolCall: false,
      structuredOutput: false,
      reasoning: false,
    })
  })

  it('accepts either structured_output or response_schema as structured output support', () => {
    expect(enricher.enrich({
      id: 'schema-only',
      metadata: { capabilities: { structured_output: false, response_schema: true } },
    }, context)).toEqual({ structuredOutput: true })

    expect(enricher.enrich({
      id: 'structured-only',
      metadata: { capabilities: { structured_output: true } },
    }, context)).toEqual({ structuredOutput: true })

    expect(enricher.enrich({
      id: 'none',
      metadata: { capabilities: { vision: true } },
    }, context)).toEqual({
      modalities: { input: ['text', 'image'], output: ['text'] },
    })
  })

  it('preserves free rates and skips invalid cache rates', () => {
    expect(enricher.enrich({
      id: 'free',
      metadata: {
        pricing: {
          currency: 'USD',
          input_per_mtok: 0,
          output_per_mtok: 0,
          cached_input_per_mtok: 0,
          cache_write_per_mtok: 0,
        },
      },
    }, context)).toEqual({
      cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    })

    expect(enricher.enrich({
      id: 'invalid-cache',
      metadata: {
        pricing: {
          currency: 'USD',
          input_per_mtok: 0.3,
          output_per_mtok: 1.2,
          cached_input_per_mtok: -1,
          cache_write_per_mtok: Number.POSITIVE_INFINITY,
        },
      },
    }, context)).toEqual({
      cost: { input: 0.3, output: 1.2 },
    })
  })

  it('ignores partial, non-USD, and non-flat pricing modes', () => {
    expect(enricher.enrich({
      id: 'partial',
      metadata: { pricing: { currency: 'USD', input_per_mtok: 0.3 } },
    }, context)).toEqual({})

    expect(enricher.enrich({
      id: 'eur',
      metadata: { pricing: { currency: 'EUR', input_per_mtok: 1, output_per_mtok: 2 } },
    }, context)).toEqual({})

    expect(enricher.enrich({
      id: 'implicit-usd',
      metadata: { pricing: { input_per_mtok: 1, output_per_mtok: 2 } },
    }, context)).toEqual({
      cost: { input: 1, output: 2 },
    })

    expect(enricher.enrich({
      id: 'time-windowed',
      metadata: {
        pricing: {
          currency: 'USD',
          input_per_mtok: 1.32,
          output_per_mtok: 3.96,
          cached_input_per_mtok: 0.044,
          cache_write_per_mtok: 0,
          time_windows: [{
            label: 'off_peak',
            pricing: { input_per_mtok: 0.66, output_per_mtok: 1.98, cached_input_per_mtok: 0.022 },
          }],
          tiers: [{ up_to_mtok: 200, input_per_mtok: 0.5, output_per_mtok: 1.5 }],
        },
      },
    }, context)).toEqual({
      cost: { input: 1.32, output: 3.96, cache_read: 0.044, cache_write: 0 },
    })
  })

  it('filters known non-chat modes only when requested', () => {
    const model = { id: 'image-model', metadata: { modes: ['image_generation'] } }
    expect(enricher.enrich(model, context)).toEqual({ skip: true })
    expect(enricher.enrich(model, { filterNonChat: false })).toEqual({})

    expect(enricher.enrich({
      id: 'chat-and-responses',
      metadata: { modes: ['chat', 'responses'] },
    }, context)).toEqual({})

    expect(enricher.enrich({
      id: 'untyped',
      metadata: { context_window: 8_192 },
    }, context)).toEqual({
      limit: { context: 8_192, output: 8_192 },
    })

    expect(enricher.enrich({
      id: 'empty-modes',
      metadata: { modes: [] },
    }, context)).toEqual({})
  })

  it('trims display names and tolerates malformed metadata', () => {
    expect(enricher.enrich({
      id: 'named',
      metadata: {
        display_name: '  Demo Model  ',
        context_window: -1,
        max_output_tokens: 'large',
      },
    }, context)).toEqual({
      metadataName: 'Demo Model',
    })

    expect(enricher.enrich({
      id: 'blank-name',
      metadata: { display_name: '   ', capabilities: 'invalid', pricing: [] },
    }, context)).toEqual({})

    expect(enricher.enrich({ id: 'no-metadata', metadata: null }, context)).toEqual({})
  })
})
