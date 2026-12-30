import { describe, expect, it, vi } from 'vitest'
import { createRapidMLXEnricher } from '../src/utils/model-info/rapid-mlx'
import { discoverInventory } from '../src/v2/discovery'
import { parseProviderDiscoveryOptions } from '../src/v2/provider-config'

const context = { filterNonChat: true }
const enricher = createRapidMLXEnricher()

// Trimmed from a live Rapid-MLX `/v1/models` entry.
const chatRow = {
  id: 'mlx-community/Qwen3.5-4B-MLX-4bit',
  object: 'model',
  created: 1798028449,
  owned_by: 'rapid-mlx',
  tool_call_parser: 'hermes',
  reasoning_parser: 'qwen3',
  always_reasoning: false,
  modality: 'image',
  context_window: 262_144,
  max_model_len: 262_144,
  capabilities: ['text', 'vision', 'tools'],
}

describe('Rapid-MLX inline model metadata', () => {
  it('uses the discovery response for limits, vision, tools, and reasoning', async () => {
    const provider = {
      id: 'rapid-mlx',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8000/v1' },
    }
    const options = parseProviderDiscoveryOptions({
      enabled: true,
      modelInfoFormat: 'rapid-mlx',
    })!
    const fetcher = vi.fn(async () => Response.json({ object: 'list', data: [chatRow] }))
    const inventory = await discoverInventory([provider], new Map([[provider.id, options]]), fetcher)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8000/v1/models', expect.anything())
    const model = inventory.get(provider.id)?.get(chatRow.id)!
    expect(model.limit).toEqual({ context: 262_144, output: 32_000 })
    expect(model.capabilities).toEqual({ tools: true, input: ['text', 'image'], output: ['text'] })
    expect(model.reasoning).toBe(true)
  })

  it('prefers the served max_model_len over the native context_window', () => {
    expect(enricher.enrich({ id: 'm', context_window: 1_048_576, max_model_len: 65_536 }, context).limit)
      .toEqual({ context: 65_536, output: 32_000 })
    expect(enricher.enrich({ id: 'm', context_window: 8_192, max_model_len: null }, context).limit)
      .toEqual({ context: 8_192, output: 8_192 })
  })

  it('reports text-only chat models without tools or reasoning', () => {
    expect(enricher.enrich({
      id: 'text-only',
      max_model_len: 32_768,
      capabilities: ['text'],
      reasoning_parser: null,
      always_reasoning: false,
    }, context)).toEqual({
      limit: { context: 32_768, output: 32_000 },
      toolCall: false,
    })
  })

  it('treats always_reasoning as reasoning support', () => {
    expect(enricher.enrich({ id: 'm', capabilities: ['text', 'tools'], always_reasoning: true }, context))
      .toEqual({ toolCall: true, reasoning: true })
  })

  it('skips non-chat entries only when filterNonChat is enabled', () => {
    for (const capabilities of [['embedding'], ['rerank'], ['audio.speech'], ['image.generation']]) {
      expect(enricher.enrich({ id: 'm', capabilities }, context)).toEqual({ skip: true })
      expect(enricher.enrich({ id: 'm', capabilities }, { filterNonChat: false })).toEqual({})
    }
  })

  it('leaves missing or malformed fields unset', () => {
    expect(enricher.enrich({ id: 'plain' }, context)).toEqual({})
    expect(enricher.enrich({
      id: 'malformed',
      max_model_len: 0,
      context_window: '8192',
      capabilities: 'text',
      reasoning_parser: '  ',
    }, context)).toEqual({})
    expect(enricher.enrich({ id: 'empty', capabilities: [] }, context)).toEqual({})
  })
})
