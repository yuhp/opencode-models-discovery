import { describe, expect, it } from 'vitest'
import { createLiteLLMInlineEnricher } from '../src/utils/model-info/litellm-inline'

function modelInfo(entries: Array<{ name: string; info: Record<string, unknown> }>) {
  return {
    data: entries.map(({ name, info }) => ({
      model_name: name,
      model_info: { id: 'generated-uuid', ...info },
    })),
  }
}

function enrich(
  entries: Array<{ name: string; info: Record<string, unknown> }>,
  raw: Record<string, unknown>,
  filterNonChat = true,
) {
  return createLiteLLMInlineEnricher(modelInfo(entries)).enrich(raw, { filterNonChat })
}

describe('LiteLLM inline + model info enricher', () => {
  it('adds vision modalities from the model-info entry', () => {
    const result = enrich(
      [{ name: 'deepseek/deepseek-v4.1-flash', info: { supports_vision: true, max_input_tokens: 1000000, max_output_tokens: 128000 } }],
      { id: 'deepseek/deepseek-v4.1-flash', max_input_tokens: 1000000, max_output_tokens: 128000 },
    )

    expect(result.modalities).toEqual({ input: ['text', 'image'], output: ['text'] })
    expect(result.limit).toEqual({ context: 1000000, input: 1000000, output: 128000 })
  })

  it('keeps the inline mode when the model-info entry has none', () => {
    const result = enrich(
      [{ name: 'openai/gpt-5.3-codex', info: { max_input_tokens: 400000 } }],
      { id: 'openai/gpt-5.3-codex', mode: 'responses', max_input_tokens: 400000 },
    )

    expect(result.skip).toBe(true)
  })

  it('skips non-chat models reported only by the model-info entry', () => {
    const result = enrich(
      [{ name: 'embedder:rnd', info: { mode: 'embedding' } }],
      { id: 'embedder:rnd' },
    )

    expect(result.skip).toBe(true)
  })

  it('keeps a chat model that carries no mode in either source', () => {
    const result = enrich(
      [{ name: 'z-ai/glm-5.2', info: { max_input_tokens: 1000000 } }],
      { id: 'z-ai/glm-5.2' },
    )

    expect(result.skip).toBeUndefined()
    expect(result.limit).toEqual({ context: 1000000, input: 1000000, output: 32000 })
  })

  it('does not skip non-chat models when filterNonChat is disabled', () => {
    const result = enrich(
      [{ name: 'openai/gpt-5.3-codex', info: { max_input_tokens: 400000 } }],
      { id: 'openai/gpt-5.3-codex', mode: 'responses' },
      false,
    )

    expect(result.skip).toBeUndefined()
  })

  it('falls back to inline limits when the model-info entry is missing', () => {
    const result = enrich([], {
      id: 'xiaomi/mimo-v2-flash',
      mode: 'chat',
      max_input_tokens: 500000,
      max_output_tokens: 64000,
    })

    expect(result.limit).toEqual({ context: 500000, input: 500000, output: 64000 })
  })

  it('maps tool calling and reasoning from the model-info entry', () => {
    const result = enrich(
      [{ name: 'openai/gpt-5.6-sol', info: { supports_vision: true, supports_reasoning: true, supports_function_calling: true } }],
      { id: 'openai/gpt-5.6-sol' },
    )

    expect(result.toolCall).toBe(true)
    expect(result.reasoning).toBe(true)
  })

  it('prefers inline limits over the model-info entry when both are present', () => {
    const result = enrich(
      [{ name: 'model-a', info: { max_input_tokens: 100000 } }],
      { id: 'model-a', max_input_tokens: 200000 },
    )

    expect(result.limit?.context).toBe(200000)
  })

  it('preserves model-info output limit when inline only provides max_input_tokens', () => {
    const result = enrich(
      [{ name: 'model-b', info: { max_input_tokens: 100000, max_output_tokens: 64000 } }],
      { id: 'model-b', max_input_tokens: 200000 },
    )

    expect(result.limit).toEqual({ context: 200000, input: 200000, output: 64000 })
  })
})