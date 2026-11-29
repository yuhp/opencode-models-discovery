import { describe, expect, it, vi } from 'vitest'
import { createGproxyEnricher } from '../src/utils/model-info/gproxy'
import { prepareModelEnricher } from '../src/core/model-enrichment'
import { resolveModelInfoEnricher } from '../src/core/enricher-resolver'
import { ModelInfoFormat } from '../src/types/plugin-config'

const BASE_URL = 'https://gproxy.example/v1'

function jsonResponse(body: unknown, status = 200): Response {
  if (status >= 200 && status < 300) return Response.json(body)
  return new Response(null, { status })
}

// Native gproxy catalog shape keyed by slug.
const CATALOG_MODELS_FORM = {
  models: [
    {
      slug: 'gemma-bls',
      display_name: 'Gemma BLS',
      context_window: 131_072,
      max_output_tokens: 32_000,
      supported_reasoning_levels: [{ effort: 'high', description: 'High reasoning effort' }],
      supported_parameters: ['tools'],
    },
    {
      slug: 'catalog-only',
      supported_reasoning_levels: ['high'],
    },
  ],
}

// OpenAI-style Codex-channel list keyed by id.
const CATALOG_DATA_FORM = {
  object: 'list',
  data: [
    {
      id: 'gpt-6-astra',
      display_name: 'Astra',
      context_window: 272_000,
      max_context_window: 272_000,
      max_output_tokens: 4_000,
      input_modalities: ['text', 'image'],
      supported_reasoning_levels: [{ effort: 'xhigh', description: 'More reasoning' }],
    },
  ],
}

async function enrichedCatalog(body: unknown, ids: string[]) {
  const fetcher = vi.fn().mockResolvedValue(jsonResponse(body))
  const enricher = createGproxyEnricher({ baseURL: BASE_URL, endpoint: '/v1/models', fetcher })
  await prepareModelEnricher(enricher, ids)
  return { fetcher, enricher }
}

describe('Gproxy model info enricher', () => {
  it('enriches from inline metadata without any catalog request when no endpoint is configured', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({}))
    const enricher = createGproxyEnricher({ baseURL: BASE_URL, fetcher })

    await prepareModelEnricher(enricher, ['inline-reason'])

    expect(fetcher).not.toHaveBeenCalled()

    const result = enricher.enrich(
      {
        id: 'inline-reason',
        display_name: 'Inline Thinker',
        context_window: 100_000,
        max_output_tokens: 8_000,
        supported_reasoning_levels: [{ effort: 'high' }],
      },
      { filterNonChat: true },
    )
    expect(result).toEqual({
      metadataName: 'Inline Thinker',
      limit: { context: 100_000, output: 8_000 },
      reasoning: true,
      variants: { high: { reasoningEffort: 'high' } },
    })
  })

  it('makes no request for an empty id list, even with an endpoint configured', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(CATALOG_MODELS_FORM))
    const enricher = createGproxyEnricher({ baseURL: BASE_URL, endpoint: '/v1/models', fetcher })

    await prepareModelEnricher(enricher, [])

    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'data[] form keyed by id',
      body: CATALOG_DATA_FORM,
      id: 'gpt-6-astra',
      expected: {
        metadataName: 'Astra',
        limit: { context: 272_000, output: 4_000 },
        modalities: { input: ['text', 'image'] },
        reasoning: true,
        variants: { xhigh: { reasoningEffort: 'xhigh' } },
      },
    },
    {
      name: 'models[] form keyed by slug',
      body: CATALOG_MODELS_FORM,
      id: 'gemma-bls',
      expected: {
        metadataName: 'Gemma BLS',
        limit: { context: 131_072, output: 32_000 },
        reasoning: true,
        variants: { high: { reasoningEffort: 'high' } },
        toolCall: true,
      },
    },
  ])('issues a single configured catalog GET and maps by %s', async ({ body, id, expected }) => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(body))
    const enricher = createGproxyEnricher({ baseURL: BASE_URL, endpoint: '/v1/models', fetcher })

    await prepareModelEnricher(enricher, [id])

    expect(fetcher).toHaveBeenCalledOnce()
    const call = fetcher.mock.calls[0]
    expect(call?.[0]).toBe('https://gproxy.example/v1/models')
    expect((call?.[1] as { headers: Headers }).headers.get('accept')).toBe('application/json')

    expect(enricher.enrich({ id }, { filterNonChat: true })).toEqual(expected)
  })

  it('matches catalog entries by exact id and ignores extras not in the prepare list', async () => {
    const body = {
      models: [
        { slug: 'gemma-bls', supported_reasoning_levels: ['high'] },
        { slug: 'gemma-bls-short', supported_reasoning_levels: ['high'] },
      ],
    }
    const { enricher } = await enrichedCatalog(body, ['gemma-bls'])

    // Exact match succeeds.
    expect(enricher.enrich({ id: 'gemma-bls' }, { filterNonChat: true }).variants)
      .toEqual({ high: { reasoningEffort: 'high' } })
    // A catalog-only extra id is never surfaced.
    expect(enricher.enrich({ id: 'gemma-bls-short' }, { filterNonChat: true })).toEqual({})
    // An unrelated id is likewise untouched.
    expect(enricher.enrich({ id: 'unknown' }, { filterNonChat: true })).toEqual({})
  })

  it('prefers inline metadata and falls back to the catalog only when a field is absent', async () => {
    const { enricher } = await enrichedCatalog(CATALOG_MODELS_FORM, ['gemma-bls'])

    const result = enricher.enrich(
      { id: 'gemma-bls', display_name: 'Inline Name', context_window: 4_096 },
      { filterNonChat: true },
    )
    // Inline display_name wins over the catalog name; inline context wins over catalog context.
    expect(result.metadataName).toBe('Inline Name')
    expect(result.limit?.context).toBe(4_096)
    // Catalog still supplies reasoning that the inline model lacks.
    expect(result.variants).toEqual({ high: { reasoningEffort: 'high' } })
  })

  it('publishes advertised reasoning efforts verbatim, preserving case and trimming', async () => {
    const body = {
      models: [
        {
          slug: 'gemma-bls',
          supported_reasoning_levels: [
            { effort: 'High', description: 'High' },
            { effort: 'Custom', description: 'Custom' },
            { effort: '  Ultra  ', description: 'Ultra' },
          ],
        },
      ],
    }
    const { enricher } = await enrichedCatalog(body, ['gemma-bls'])

    const result = enricher.enrich({ id: 'gemma-bls' }, { filterNonChat: true })
    // Effort is taken as-is after trim: no allowlist, no case folding.
    expect(result.variants).toEqual({
      High: { reasoningEffort: 'High' },
      Custom: { reasoningEffort: 'Custom' },
      Ultra: { reasoningEffort: 'Ultra' },
    })
  })

  it('sends a custom relative endpoint with a bearer auth header', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(CATALOG_MODELS_FORM))
    const enricher = createGproxyEnricher({
      baseURL: BASE_URL,
      endpoint: '/v1/custom',
      apiKey: 'secret-key',
      fetcher,
    })

    await prepareModelEnricher(enricher, ['gemma-bls'])

    const call = fetcher.mock.calls[0]
    expect(call?.[0]).toBe('https://gproxy.example/v1/custom')
    const headers = call?.[1].headers as Headers
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.get('authorization')).toBe('Bearer secret-key')
  })

  it('omits the auth header when no apiKey is provided', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(CATALOG_MODELS_FORM))
    const enricher = createGproxyEnricher({ baseURL: BASE_URL, endpoint: '/v1/custom', fetcher })

    await prepareModelEnricher(enricher, ['gemma-bls'])

    const call = fetcher.mock.calls[0]
    const headers = call?.[1].headers as Headers
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('accept')).toBe('application/json')
  })

  it('honors an absolute modelInfoEndpoint override', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(CATALOG_MODELS_FORM))
    const enricher = createGproxyEnricher({
      baseURL: BASE_URL,
      endpoint: 'http://proxy.example/catalog',
      fetcher,
    })

    await prepareModelEnricher(enricher, ['gemma-bls'])

    const call = fetcher.mock.calls[0]
    expect(call?.[0]).toBe('http://proxy.example/catalog')
  })

  it.each([
    { kind: 'HTTP 500', response: () => jsonResponse({}, 500) },
    { kind: 'network rejection', response: () => Promise.reject(new Error('offline')) },
    {
      kind: 'invalid JSON body',
      response: () => ({ ok: true, status: 200, json: async () => { throw new Error('not json') } } as Response),
    },
  ])('degrades to inline on a %s', async ({ response }) => {
    const fetcher = vi.fn(response)
    const enricher = createGproxyEnricher({ baseURL: BASE_URL, endpoint: '/v1/models', fetcher })

    await prepareModelEnricher(enricher, ['inline-reason'])

    const result = enricher.enrich({ id: 'inline-reason', supported_reasoning_levels: ['medium'] }, { filterNonChat: true })
    expect(result).toMatchObject({
      reasoning: true,
      variants: { medium: { reasoningEffort: 'medium' } },
    })
  })

  it('keeps inline metadata when the configured endpoint URL is invalid', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(CATALOG_MODELS_FORM))
    let enricher: ReturnType<typeof createGproxyEnricher>
    expect(() => {
      enricher = createGproxyEnricher({ baseURL: BASE_URL, endpoint: '//[', fetcher })
    }).not.toThrow()

    await expect(prepareModelEnricher(enricher, ['inline-reason'])).resolves.toBeUndefined()

    expect(fetcher).not.toHaveBeenCalled()
    const result = enricher.enrich({ id: 'inline-reason', supported_reasoning_levels: ['medium'] }, { filterNonChat: true })
    expect(result).toMatchObject({
      reasoning: true,
      variants: { medium: { reasoningEffort: 'medium' } },
    })
  })

  it('lets explicit thinking_supported:false and supported_parameters:[] override a contradictory catalog', async () => {
    const { enricher } = await enrichedCatalog(CATALOG_MODELS_FORM, ['gemma-bls'])

    const result = enricher.enrich(
      { id: 'gemma-bls', thinking_supported: false, supported_parameters: [] },
      { filterNonChat: true },
    )
    expect(result.reasoning).toBe(false)
    expect(result.toolCall).toBe(false)
    expect(result.variants).toBeUndefined()
  })

  it('registers through the shared resolver as a deferred enricher with no network at resolution', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ models: [{ slug: 'gemma-bls', supported_reasoning_levels: ['high'] }] }),
    })
    const enricher = await resolveModelInfoEnricher(
      { baseURL: BASE_URL, fetcher },
      { format: ModelInfoFormat.Gproxy, endpoint: '/v1/models' },
    )

    expect(typeof enricher?.prepare).toBe('function')
    expect(fetcher).not.toHaveBeenCalled()
  })
})
