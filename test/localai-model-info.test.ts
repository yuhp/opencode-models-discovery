import { describe, expect, it } from 'vitest'
import { createLocalAIEnricher } from '../src/utils/model-info/localai'

function capabilities(entries: Array<Record<string, unknown>>) {
  return { object: 'list', data: entries }
}

function enrich(entries: Array<Record<string, unknown>>, id = 'test-model', filterNonChat = true) {
  return createLocalAIEnricher(capabilities(entries)).enrich({ id }, { filterNonChat })
}

describe('native LocalAI enricher', () => {
  it('maps context_size and modalities from the capabilities listing', () => {
    const result = enrich([{
      id: 'ornith-1.5-9b-q4',
      object: 'model',
      capabilities: ['chat', 'vision'],
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      context_size: 262144,
    }], 'ornith-1.5-9b-q4')

    expect(result.limit).toEqual({ context: 262144, output: 32000 })
    expect(result.modalities).toEqual({ input: ['text', 'image'], output: ['text'] })
  })

  it('bounds the output limit to a small context window', () => {
    const result = enrich([{
      id: 'small',
      capabilities: ['chat'],
      input_modalities: ['text'],
      output_modalities: ['text'],
      context_size: 4096,
    }], 'small')

    expect(result.limit).toEqual({ context: 4096, output: 4096 })
  })

  it('keeps modalities when context_size is absent', () => {
    const result = enrich([{
      id: 'no-context',
      capabilities: ['chat'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    }], 'no-context')

    expect(result.limit).toBeUndefined()
    expect(result.modalities).toEqual({ input: ['text'], output: ['text'] })
  })

  it('skips non-chat capabilities when filterNonChat is enabled', () => {
    const entries = [{
      id: 'whisper',
      capabilities: ['transcription'],
      input_modalities: ['audio'],
      output_modalities: ['text'],
      context_size: 4096,
    }]

    expect(enrich(entries, 'whisper', true).skip).toBe(true)
    expect(enrich(entries, 'whisper', false).skip).toBeUndefined()
  })

  it('derives image input from the vision capability flag', () => {
    const result = enrich([{
      id: 'vision-only',
      capabilities: ['chat', 'vision'],
      context_size: 8192,
    }], 'vision-only')

    expect(result.modalities).toEqual({ input: ['text', 'image'] })
  })

  it('maps tools and thinking capability flags to toolCall and reasoning', () => {
    const arrayResult = enrich([{
      id: 'agent-model',
      capabilities: ['chat', 'tools', 'thinking'],
      context_size: 32768,
    }], 'agent-model')

    expect(arrayResult.toolCall).toBe(true)
    expect(arrayResult.reasoning).toBe(true)

    const objectResult = enrich([{
      id: 'object-flags',
      capabilities: { chat: true, tools: false, thinking: true },
      context_size: 32768,
    }], 'object-flags')

    expect(objectResult.toolCall).toBe(false)
    expect(objectResult.reasoning).toBe(true)
  })

  it('ignores models missing from the capabilities listing', () => {
    expect(enrich([{ id: 'other', context_size: 8192 }], 'test-model')).toEqual({})
  })
})