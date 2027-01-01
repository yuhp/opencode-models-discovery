import { describe, expect, it, vi } from 'vitest'
import { resolveModelInfoEnricher } from '../../src/core/enricher-resolver'
import { discoverModelDrafts } from '../../src/core/discovery-pipeline'
import { mapToV1Model, mapToDiscoveredV2Model } from '../../src/core/model-mapper'
import { ModelInfoFormat } from '../../src/types/plugin-config'
import { create9RouterEnricher } from '../../src/utils/model-info/9router'

const enricher = create9RouterEnricher()
const context = { filterNonChat: true }

// Representative 9router /v1/models combo response (synthetic ID).
const combo = {
  id: 'my-combo',
  object: 'model',
  owned_by: 'combo',
  context_length: 1_050_000,
  max_completion_tokens: 128_000,
  capabilities: {
    contextWindow: 1_050_000,
    maxOutput: 128_000,
    vision: true,
    tools: true,
    reasoning: true,
    pdf: false,
    audioInput: false,
    videoInput: false,
    imageOutput: false,
    audioOutput: false,
  },
}

describe('9router inline enrichment', () => {
  it('resolves without another request and preserves combo limits in both hosts', async () => {
    const fetcher = vi.fn()
    const resolved = await resolveModelInfoEnricher({ baseURL: 'https://gateway.example.com/v1', fetcher }, { format: ModelInfoFormat.NineRouter })
    expect(resolved).toBeDefined()
    expect(fetcher).not.toHaveBeenCalled()
    const [draft] = discoverModelDrafts([combo], {
      filter: { includeBy: [], excludeBy: [], includeRegex: [], excludeRegex: [] },
      smartModelName: false,
      enricher: resolved,
    })
    const limit = { context: 1_050_000, output: 128_000 }
    expect(mapToV1Model(draft)).toMatchObject({ limit, reasoning: true, tool_call: true, modalities: { input: ['text', 'image'], output: ['text'] } })
    expect(mapToDiscoveredV2Model(draft, { smartModelName: false })).toMatchObject({ limit, reasoning: true, capabilities: { tools: true, input: ['text', 'image'], output: ['text'] } })
  })

  it('maps modalities, explicit false capabilities and supported reasoning levels', () => {
    const result = enricher.enrich({ ...combo, capabilities: { ...combo.capabilities, tools: false, audioInput: true, videoInput: true, pdf: true, imageOutput: true, audioOutput: true }, thinking_levels: ['low', 'xhigh', 'max', 'persistent', null, '__proto__'] }, context)
    expect(result).toMatchObject({
      toolCall: false,
      reasoning: true,
      modalities: { input: ['text', 'image', 'audio', 'video', 'pdf'], output: ['text', 'image', 'audio'] },
    })
    expect(result.variants).toEqual({ low: { reasoningEffort: 'low' }, xhigh: { reasoningEffort: 'xhigh' }, max: { reasoningEffort: 'max' } })
    expect(enricher.enrich({ id: 'plain', capabilities: { vision: false, tools: false, reasoning: false }, thinking_levels: ['high'] }, context)).toEqual({ modalities: { input: ['text'], output: ['text'] }, toolCall: false, reasoning: false })
  })

  it('prefers valid top-level limits and falls back to nested limits', () => {
    expect(enricher.enrich({ ...combo, context_length: 64_000, max_completion_tokens: 8_000 }, context).limit).toEqual({ context: 64_000, output: 8_000 })
    expect(enricher.enrich({ ...combo, context_length: -1, max_completion_tokens: 'bad' }, context).limit).toEqual({ context: 1_050_000, output: 128_000 })
    expect(enricher.enrich({ id: 'output-only', max_completion_tokens: 8_000 }, context).limit).toEqual({ output: 8_000 })
    expect(enricher.enrich({ id: 'bounded', context_length: 4_000, max_completion_tokens: 8_000 }, context).limit).toEqual({ context: 4_000, output: 4_000 })
  })

  it('ignores malformed or missing metadata and honors explicit non-chat mode', () => {
    expect(enricher.enrich({ id: 'unknown' }, context)).toEqual({})
    expect(enricher.enrich({ id: 'invalid', context_length: NaN, max_completion_tokens: -1, capabilities: [] }, context)).toEqual({})
    expect(enricher.enrich({ ...combo, mode: 'rerank' }, context)).toEqual({ skip: true })
    expect(enricher.enrich({ ...combo, mode: 'rerank' }, { filterNonChat: false }).limit).toEqual({ context: 1_050_000, output: 128_000 })
  })
})
