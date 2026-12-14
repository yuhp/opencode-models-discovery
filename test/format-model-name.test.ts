import { describe, expect, it } from 'vitest'
import { formatModelName } from '../src/utils/format-model-name'

describe('formatModelName', () => {
  it('formats a bare id and a provider-prefixed id', () => {
    expect(formatModelName({ id: 'qwen3-30b-a3b' })).toBe('Qwen3 30B A3B')
    expect(formatModelName({ id: 'qwen/qwen3-30b-a3b' })).toBe('Qwen3 30B A3B')
  })

  it('names nested gateway ids after the model, not a namespace segment', () => {
    expect(formatModelName({ id: 'openrouter/moonshotai/kimi-k2.6' })).toBe('Kimi K2.6')
    expect(formatModelName({ id: 'accounts/fireworks/models/llama-v3p1-70b' })).toBe('Llama V3p1 70B')
    expect(formatModelName({ id: 'github-copilot/openai/gpt-5' })).toBe('GPT 5')
  })
})
