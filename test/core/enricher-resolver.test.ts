import { describe, expect, it, vi } from 'vitest'
import { resolveCachedModelInfoEnricher, resolveModelInfoEnricher, buildModelInfoURL } from '../../src/core/enricher-resolver'
import { prepareModelEnricher } from '../../src/core/model-enrichment'
import { ModelInfoFormat } from '../../src/types/plugin-config'

describe('shared enricher resolver', () => {
  it('builds absolute and relative model-info URLs correctly', () => {
    expect(buildModelInfoURL('http://127.0.0.1:8000/v1', '/v1/model/info'))
      .toBe('http://127.0.0.1:8000/v1/model/info')
    expect(buildModelInfoURL('http://127.0.0.1:8000/v1', 'info'))
      .toBe('http://127.0.0.1:8000/v1/info')
    expect(buildModelInfoURL('http://127.0.0.1:8000/v1', 'https://example.com/api/models'))
      .toBe('https://example.com/api/models')
  })

  it('resolves inline format enrichers without any network requests', async () => {
    const fetcher = vi.fn()
    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'http://127.0.0.1:8000', fetcher },
      { format: ModelInfoFormat.Bifrost },
    )
    expect(enricher).toBeDefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('resolves OpenRouter inline metadata without a network request', async () => {
    const fetcher = vi.fn()
    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'https://openrouter.ai/api/v1', fetcher },
      { format: ModelInfoFormat.OpenRouter },
    )

    expect(enricher).toBeDefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([
    [ModelInfoFormat.Bifrost, { context_length: 8_192 }],
    [ModelInfoFormat.VLLM, { max_model_len: 8_192 }],
    [ModelInfoFormat.LlamaSwap, { context_length: 8_192 }],
    [ModelInfoFormat.OmniRoute, { context_length: 8_192 }],
    [ModelInfoFormat.NineRouter, { context_length: 8_192, max_completion_tokens: 4_096 }],
    [ModelInfoFormat.OpenRouter, { context_length: 8_192 }],
    [ModelInfoFormat.Otari, { context_window: 8_192 }],
    [ModelInfoFormat.GoModel, { metadata: { context_window: 8_192 } }],
    [ModelInfoFormat.RapidMLX, { max_model_len: 8_192 }],
  ] as const)('rebuilds %s enrichment from the cached row', async (format, fields) => {
    const model = { id: 'model', ...fields }
    const context = { filterNonChat: true }
    const cached = resolveCachedModelInfoEnricher(format, { model: { limit: { context: 4_096 } } })
    const live = await resolveModelInfoEnricher({ baseURL: 'http://127.0.0.1:8000' }, { format })

    const enrichment = cached.enrich(model, context)
    expect(enrichment.limit?.context).toBe(8_192)
    expect(enrichment).toEqual(live?.enrich(model, context))
  })

  it('prepares GPROXY native metadata through the shared registry', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'https://gproxy.example/v1', fetcher },
      { format: ModelInfoFormat.Gproxy },
    )

    expect(enricher).toBeDefined()
    expect(fetcher).not.toHaveBeenCalled()

    await prepareModelEnricher(enricher, ['reasoner'], {
      discoveryPayload: {
        data: [{ id: 'reasoner', thinking_supported: true }],
        models: [
          { slug: 'reasoner', supported_reasoning_levels: ['low', 'xhigh'] },
          { slug: 'catalog-only', supported_reasoning_levels: ['high'] },
        ],
      },
    })

    expect(enricher!.enrich({ id: 'reasoner' }, { filterNonChat: true })).toEqual({
      reasoning: true,
      variants: {
        low: { reasoningEffort: 'low' },
        xhigh: { reasoningEffort: 'xhigh' },
      },
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('resolves Ollama as a deferred enricher without fetching at resolution time', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        parameters: 'num_ctx 8192',
        capabilities: ['completion', 'tools'],
      }),
    })
    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'http://127.0.0.1:11434/v1', fetcher },
      { format: ModelInfoFormat.Ollama },
    )

    expect(enricher).toBeDefined()
    expect(fetcher).not.toHaveBeenCalled()

    await enricher!.prepare!(['gemma3'])

    expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:11434/api/show', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ model: 'gemma3' }),
    }))
    expect(enricher!.enrich({ id: 'gemma3' }, { filterNonChat: true })).toMatchObject({
      limit: { context: 8_192 },
      toolCall: true,
    })
  })

  it('resolves remote LiteLLM format with authentication and timeout', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{
          model_name: 'chat-model',
          model_info: {
            max_tokens: 4096,
            max_input_tokens: 32768,
            mode: 'chat',
          },
        }],
      }),
    })

    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'http://127.0.0.1:4000', apiKey: 'example-api-key', fetcher },
      { format: ModelInfoFormat.LiteLLM },
    )

    expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:4000/v1/model/info', expect.objectContaining({
      method: 'GET',
    }))
    expect(enricher).toBeDefined()
    const result = enricher?.enrich({ id: 'chat-model' } as any, { filterNonChat: true })
    expect(result?.limit).toEqual({ context: 32768, output: 4096, input: 32768 })
  })

  it('gracefully handles remote fetch failures', async () => {
    const warn = vi.fn()
    const fetcher = vi.fn().mockRejectedValue(new Error('network error'))

    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'http://127.0.0.1:4000', fetcher, logger: { warn } },
      { format: ModelInfoFormat.LiteLLM },
    )

    expect(enricher).toBeUndefined()
    expect(warn).toHaveBeenCalledWith('Provider model info discovery failed', expect.objectContaining({
      format: ModelInfoFormat.LiteLLM,
    }))
  })

  it('resolves LocalAI from the capabilities endpoint by default', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        object: 'list',
        data: [{
          id: 'ornith-1.5-9b-q4',
          capabilities: ['chat', 'vision'],
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
          context_size: 262144,
        }],
      }),
    })

    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'http://127.0.0.1:8080/v1', fetcher },
      { format: ModelInfoFormat.LocalAI },
    )

    expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8080/v1/models/capabilities', expect.objectContaining({
      method: 'GET',
    }))
    expect(enricher).toBeDefined()
    expect(enricher?.enrich({ id: 'ornith-1.5-9b-q4' }, { filterNonChat: true })).toEqual({
      limit: { context: 262144, output: 32000 },
      modalities: { input: ['text', 'image'], output: ['text'] },
    })
  })

  it('resolves litellm-inline against the model info endpoint by default', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{
          model_name: 'deepseek/deepseek-v4.1-flash',
          model_info: {
            id: 'uuid',
            supports_vision: true,
            max_input_tokens: 1000000,
            max_output_tokens: 128000,
          },
        }],
      }),
    })

    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'https://gateway.example/v1', apiKey: 'example', fetcher },
      { format: ModelInfoFormat.LiteLLMInline },
    )

    expect(fetcher).toHaveBeenCalledWith('https://gateway.example/v1/model/info', expect.objectContaining({
      method: 'GET',
    }))
    expect(enricher).toBeDefined()
    expect(enricher?.enrich({ id: 'deepseek/deepseek-v4.1-flash' }, { filterNonChat: true })).toEqual({
      limit: { context: 1000000, input: 1000000, output: 128000 },
      modalities: { input: ['text', 'image'], output: ['text'] },
    })
  })

  it('returns undefined and warns on unsupported format', async () => {
    const warn = vi.fn()
    const enricher = await resolveModelInfoEnricher(
      { baseURL: 'http://127.0.0.1:4000', logger: { warn } },
      { format: 'unknown-format' as any },
    )
    expect(enricher).toBeUndefined()
    expect(warn).toHaveBeenCalledWith('Unsupported provider model info format', expect.objectContaining({
      format: 'unknown-format',
    }))
  })
})
