import { describe, expect, it, vi } from 'vitest'
import { createGproxyEnricher } from '../src/utils/model-info/gproxy'
import { prepareModelEnricher } from '../src/core/model-enrichment'
import { resolveModelInfoEnricher } from '../src/core/enricher-resolver'
import { ModelInfoFormat } from '../src/types/plugin-config'

const BASE_URL = 'https://gproxy.example/v1'
const CONTEXT = { baseURL: BASE_URL }

// Shared metadata surfaced by both catalog schemas, plus the neutral result
// an inline-only model without reasoning yields.
const METADATA = {
  display_name: 'Astra',
  context_window: 272_000,
  max_context_window: 272_000,
  max_output_tokens: 4_000,
  input_modalities: ['text', 'image'],
  supported_reasoning_levels: [{ effort: 'xhigh' }],
}

const EXPECTED = {
  metadataName: 'Astra',
  limit: { context: 272_000, output: 4_000 },
  modalities: { input: ['text', 'image'] },
  reasoning: true,
  variants: { xhigh: { reasoningEffort: 'xhigh' } },
}

const CATALOG_SCHEMA = [
  { kind: 'data[]', name: 'keyed by id', id: 'gpt-6-astra', body: { data: [{ id: 'gpt-6-astra', ...METADATA }] } },
  { kind: 'models[]', name: 'keyed by slug', id: 'gemma-astra', body: { models: [{ slug: 'gemma-astra', ...METADATA }] } },
]

const INLINE_REASONER = { id: 'inline-reason', supported_reasoning_levels: ['medium'] }
const INLINE_REASONER_RESULT = { reasoning: true, variants: { medium: { reasoningEffort: 'medium' } } }

describe('gproxy inline metadata (no endpoint)', () => {
  it('prepares inline metadata without a request', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const enricher = createGproxyEnricher({ ...CONTEXT, fetcher })

    await expect(enricher.prepare!(['inline-reason'], {
      discoveryPayload: {
        data: [{ id: 'inline-reason' }],
      },
    })).resolves.toBeUndefined()

    const result = enricher.enrich({
      id: 'inline-reason',
      display_name: 'Inline Thinker',
      context_window: 100_000,
      max_output_tokens: 8_000,
      supported_reasoning_levels: [{ effort: 'high' }],
    }, { filterNonChat: true })

    expect(result).toEqual({
      metadataName: 'Inline Thinker',
      limit: { context: 100_000, output: 8_000 },
      reasoning: true,
      variants: { high: { reasoningEffort: 'high' } },
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('reports reasoning with an empty variant map when supported but no levels advertised', () => {
    const enricher = createGproxyEnricher({ ...CONTEXT })
    expect(enricher.enrich({ id: 'x', thinking_supported: true }, { filterNonChat: true }))
      .toEqual({ reasoning: true, variants: {} })
  })
})

describe('gproxy catalog selection', () => {
  it.each(CATALOG_SCHEMA)('issues a single configured catalog GET and maps by $kind catalog by $name', async ({ body, id }) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/models', fetcher })

    await expect(enricher.prepare!([id])).resolves.toBeUndefined()

    expect(fetcher).toHaveBeenCalledOnce()
    const [url, init] = fetcher.mock.calls[0]
    expect(url).toBe('https://gproxy.example/v1/models')
    expect((init.headers as Headers).get('accept')).toBe('application/json')

    expect(enricher.enrich({ id }, { filterNonChat: true })).toEqual(EXPECTED)
  })

  it('makes no request for an empty id list, even with an endpoint', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [] }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/models', fetcher })

    await expect(enricher.prepare!([])).resolves.toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('matches by exact id and excludes catalog-only and unknown ids', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      models: [
        { slug: 'gemma-bls', supported_reasoning_levels: ['high'] },
        { slug: 'gemma-bls-short', supported_reasoning_levels: ['high'] },
      ],
    }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/models', fetcher })
    await expect(enricher.prepare!(['gemma-bls'])).resolves.toBeUndefined()

    expect(enricher.enrich({ id: 'gemma-bls' }, { filterNonChat: true }).variants)
      .toEqual({ high: { reasoningEffort: 'high' } })
    expect(enricher.enrich({ id: 'gemma-bls-short' }, { filterNonChat: true })).toEqual({})
    expect(enricher.enrich({ id: 'unknown' }, { filterNonChat: true })).toEqual({})
  })

  it('lets the standard data[] row win when an id appears in both catalogs', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      models: [{ slug: 'dup', display_name: 'Native', supported_reasoning_levels: ['low'] }],
      data: [{ id: 'dup', display_name: 'Standard', supported_reasoning_levels: ['high'] }],
    }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/models', fetcher })
    await expect(enricher.prepare!(['dup'])).resolves.toBeUndefined()

    expect(enricher.enrich({ id: 'dup' }, { filterNonChat: true }))
      .toEqual({ metadataName: 'Standard', reasoning: true, variants: { high: { reasoningEffort: 'high' } } })
  })
})

describe('gproxy precedence (inline vs catalog)', () => {
  it('fills missing standard catalog levels from the matching native row', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      data: [{ id: 'dup', display_name: 'Standard' }],
      models: [{ slug: 'dup', display_name: 'Native', supported_reasoning_levels: ['xhigh'] }],
    }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/catalog', fetcher })

    await enricher.prepare!(['dup'])

    expect(enricher.enrich({ id: 'dup' }, { filterNonChat: true })).toEqual({
      metadataName: 'Standard',
      reasoning: true,
      variants: { xhigh: { reasoningEffort: 'xhigh' } },
    })
  })

  it('uses native discovery levels when the catalog fails and respects explicit inline values', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 500 }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/catalog', fetcher })
    const context = { filterNonChat: true }

    await enricher.prepare!(['native', 'disabled'], {
      discoveryPayload: {
        models: [
          { slug: 'native', supported_reasoning_levels: ['xhigh'] },
          { slug: 'disabled', thinking_supported: false, supported_reasoning_levels: ['xhigh'] },
        ],
      },
    })

    expect(enricher.enrich({ id: 'native' }, context).variants)
      .toEqual({ xhigh: { reasoningEffort: 'xhigh' } })
    expect(enricher.enrich({ id: 'native', thinking_supported: true, reasoning_levels: [] }, context).variants)
      .toEqual({})
    expect(enricher.enrich({ id: 'native', thinking_supported: false }, context)).toEqual({ reasoning: false })
    expect(enricher.enrich({ id: 'disabled' }, context)).toEqual({ reasoning: false })
  })

  it('prefers discovery levels over a separately configured catalog', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      data: [{ id: 'dup', reasoning_levels: ['low'] }],
    }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/catalog', fetcher })
    const context = { filterNonChat: true }

    await enricher.prepare!(['dup'], {
      discoveryPayload: {
        models: [
          { slug: 'dup', supported_reasoning_levels: ['xhigh'] },
        ],
      },
    })

    expect(enricher.enrich({ id: 'dup' }, context).variants)
      .toEqual({ xhigh: { reasoningEffort: 'xhigh' } })
    expect(enricher.enrich({ id: 'dup', supported_reasoning_levels: ['high'] }, context).variants)
      .toEqual({ high: { reasoningEffort: 'high' } })
  })

  const CATALOG = {
    models: [{ slug: 'gemma-bls', display_name: 'Catalog Name', context_window: 131_072, supported_reasoning_levels: [{ effort: 'high' }] }],
  }

  async function enriched() {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(CATALOG))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/models', fetcher })
    await expect(enricher.prepare!(['gemma-bls'])).resolves.toBeUndefined()
    return enricher
  }

  it('prefers inline metadata and falls back to the catalog only for absent fields', async () => {
    const enricher = await enriched()

    const result = enricher.enrich({ id: 'gemma-bls', display_name: 'Inline Name', context_window: 4_096 }, { filterNonChat: true })
    expect(result.metadataName).toBe('Inline Name')
    expect(result.limit?.context).toBe(4_096)
    expect(result.variants).toEqual({ high: { reasoningEffort: 'high' } })
  })

  it('lets explicit thinking_supported:false and supported_parameters:[] override a contradictory catalog', async () => {
    const enricher = await enriched()

    const result = enricher.enrich({ id: 'gemma-bls', thinking_supported: false, supported_parameters: [] }, { filterNonChat: true })
    expect(result.reasoning).toBe(false)
    expect(result.toolCall).toBe(false)
    expect(result.variants).toBeUndefined()
  })

  it('publishes advertised reasoning efforts verbatim, preserving case and trimming', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      models: [{
        slug: 'gemma-bls',
        supported_reasoning_levels: [
          { effort: 'High' },
          { effort: 'Custom' },
          { effort: '  Ultra  ' },
        ],
      }],
    }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/models', fetcher })
    await expect(enricher.prepare!(['gemma-bls'])).resolves.toBeUndefined()

    expect(enricher.enrich({ id: 'gemma-bls' }, { filterNonChat: true }).variants)
      .toEqual({ High: { reasoningEffort: 'High' }, Custom: { reasoningEffort: 'Custom' }, Ultra: { reasoningEffort: 'Ultra' } })
  })
})

describe('gproxy catalog request options', () => {
  const BODY = { models: [{ slug: 'gemma-bls', supported_reasoning_levels: ['high'] }] }

  it('sends a custom relative endpoint with a bearer auth header', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(BODY))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/custom', apiKey: 'secret-key', fetcher })
    await expect(enricher.prepare!(['gemma-bls'])).resolves.toBeUndefined()

    const [url, init] = fetcher.mock.calls[0]
    expect(url).toBe('https://gproxy.example/v1/custom')
    expect((init.headers as Headers).get('accept')).toBe('application/json')
    expect((init.headers as Headers).get('authorization')).toBe('Bearer secret-key')
  })

  it('omits the auth header when no apiKey is provided', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(BODY))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/custom', fetcher })
    await expect(enricher.prepare!(['gemma-bls'])).resolves.toBeUndefined()

    const [, init] = fetcher.mock.calls[0]
    expect((init.headers as Headers).get('authorization')).toBeNull()
    expect((init.headers as Headers).get('accept')).toBe('application/json')
  })

  it('honors an absolute modelInfoEndpoint override', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(BODY))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: 'http://proxy.example/catalog', fetcher })
    await expect(enricher.prepare!(['gemma-bls'])).resolves.toBeUndefined()

    expect(fetcher.mock.calls[0]?.[0]).toBe('http://proxy.example/catalog')
  })
})

describe('gproxy falls back to inline on catalog failures', () => {
  it.each([
    { kind: 'HTTP 500', respond: () => new Response(null, { status: 500 }) },
    { kind: 'rejected fetch', respond: () => Promise.reject(new Error('offline')) },
    { kind: 'malformed JSON body', respond: () => new Response('not json') },
  ])('degrades to inline on a %s', async ({ respond }) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => respond())
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/models', fetcher })

    await expect(enricher.prepare!(['inline-reason'])).resolves.toBeUndefined()
    expect(enricher.enrich(INLINE_REASONER, { filterNonChat: true })).toEqual(INLINE_REASONER_RESULT)
  })

  it('keeps inline metadata when the endpoint URL is invalid', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [] }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '//[', fetcher })

    await expect(enricher.prepare!(['inline-reason'])).resolves.toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
    expect(enricher.enrich(INLINE_REASONER, { filterNonChat: true })).toEqual(INLINE_REASONER_RESULT)
  })

  it('keeps inline metadata when the auth header is malformed', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [] }))
    const enricher = createGproxyEnricher({ ...CONTEXT, endpoint: '/v1/models', apiKey: 'bad\nkey', fetcher })

    await expect(enricher.prepare!(['inline-reason'])).resolves.toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
    expect(enricher.enrich(INLINE_REASONER, { filterNonChat: true })).toEqual(INLINE_REASONER_RESULT)
  })
})

describe('gproxy resolver', () => {
  it('registers as a deferred enricher with no network at resolution', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const enricher = await resolveModelInfoEnricher(
      { baseURL: BASE_URL, fetcher },
      { format: ModelInfoFormat.Gproxy, endpoint: '/v1/models' },
    )

    expect(typeof enricher?.prepare).toBe('function')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('degrades gracefully to inline metadata when resolveModelInfoEnricher receives a malformed endpoint', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const enricher = await resolveModelInfoEnricher(
      { baseURL: BASE_URL, apiKey: 'secret-token', fetcher },
      { format: ModelInfoFormat.Gproxy, endpoint: '//[' },
    )

    expect(enricher).toBeDefined()
    await expect(enricher!.prepare!(['inline-reason'])).resolves.toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
    expect(enricher!.enrich(INLINE_REASONER, { filterNonChat: true })).toEqual(INLINE_REASONER_RESULT)
  })
})
