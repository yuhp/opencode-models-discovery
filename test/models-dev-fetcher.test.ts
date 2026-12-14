import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fetchModelsDevData, lookupModelsDevData, modelsDevTestUtils, resolveModelInfoAlias } from '../src/utils/models-dev-fetcher.ts'

describe('models.dev fetcher', () => {
  beforeEach(() => {
    modelsDevTestUtils.resetCache()
  })

  it('should parse provider-nested models.dev data', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      openai: {
        models: {
          'gpt-4o': {
            id: 'gpt-4o',
            tool_call: true,
            limit: { context: 128000, output: 16384 }
          }
        }
      }
    })

    expect(cache.get('openai/gpt-4o')).toEqual(expect.objectContaining({
      id: 'openai/gpt-4o',
      tool_call: true,
      limit: { context: 128000, input: undefined, output: 16384 }
    }))
  })

  it('should parse flat models.dev data keyed by model id', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      'openai/gpt-4o': {
        tool_call: true,
        limit: { context: 128000 }
      }
    })

    expect(cache.get('openai/gpt-4o')).toEqual(expect.objectContaining({
      id: 'openai/gpt-4o',
      tool_call: true,
      limit: { context: 128000, input: undefined, output: undefined }
    }))
  })

  it('should match exact and same-provider model variants', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      openai: {
        models: {
          'gpt-4o': { id: 'gpt-4o', tool_call: true },
          'gpt-4o-mini': { id: 'gpt-4o-mini', tool_call: false }
        }
      },
      anthropic: {
        models: {
          'claude-3-5-sonnet': { id: 'claude-3-5-sonnet', reasoning: true }
        }
      }
    })

    expect(lookupModelsDevData('openai/gpt-4o-mini', cache)?.id).toBe('openai/gpt-4o-mini')
    expect(lookupModelsDevData('openai/gpt-4o-2024-11-20', cache)?.id).toBe('openai/gpt-4o')
  })

  it('should normalize gateway prefixes and provider variants before lookup', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      'moonshotai/kimi-k2.6': {
        name: 'Kimi K2.6',
        modalities: { input: ['text', 'image'], output: ['text'] }
      },
      'deepseek/deepseek-v4-flash': {
        name: 'DeepSeek V4 Flash',
        reasoning: true
      }
    })

    expect(lookupModelsDevData('openrouter/moonshotai/kimi-k2.6:free', cache)?.id).toBe('moonshotai/kimi-k2.6')
    expect(lookupModelsDevData('gateway/deepseek/deepseek-v4-flash', cache)?.id).toBe('deepseek/deepseek-v4-flash')
  })

  it('should match model id segments without requiring the provider to match', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      openai: {
        models: {
          'shared-model': { id: 'shared-model', tool_call: true }
        }
      }
    })

    expect(lookupModelsDevData('custom/shared-model', cache)?.id).toBe('openai/shared-model')
  })

  it('should not match ambiguous duplicate model id segments', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      providerA: {
        models: {
          'shared-model': { id: 'shared-model', tool_call: true }
        }
      },
      providerB: {
        models: {
          'shared-model': { id: 'shared-model', tool_call: false }
        }
      }
    })

    expect(lookupModelsDevData('custom/shared-model', cache)).toBeUndefined()
  })

  it('should allow model-only matches when provider is absent', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      openai: {
        models: {
          'gpt-4o': { id: 'gpt-4o', tool_call: true }
        }
      }
    })

    expect(lookupModelsDevData('gpt-4o', cache)?.id).toBe('openai/gpt-4o')
  })

  it('should require a strong prefix match', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      openai: {
        models: {
          gpt: { id: 'gpt', tool_call: true }
        }
      }
    })

    expect(lookupModelsDevData('openai/gpt-4o-2024-11-20', cache)).toBeUndefined()
  })

  it('should not match ambiguous tied prefix candidates', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      providerA: {
        models: {
          'shared-model-alpha': { id: 'shared-model-alpha', tool_call: true }
        }
      },
      providerB: {
        models: {
          'shared-model-beta': { id: 'shared-model-beta', tool_call: false }
        }
      }
    })

    expect(lookupModelsDevData('custom/shared-model', cache)).toBeUndefined()
  })

  it('should cache models.dev data separately for each URL', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const id = String(url).includes('mirror.example') ? 'mirror-model' : 'default-model'
      return new Response(JSON.stringify({ test: { models: { [id]: { id } } } }))
    })

    const defaultModels = await fetchModelsDevData()
    const mirrorModels = await fetchModelsDevData('https://mirror.example/models.json')
    await fetchModelsDevData('https://mirror.example/models.json')

    expect(defaultModels.has('test/default-model')).toBe(true)
    expect(mirrorModels.has('test/mirror-model')).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    fetchMock.mockRestore()
  })
})

describe('models.dev model info aliases', () => {
  beforeEach(() => {
    modelsDevTestUtils.resetCache()
  })

  const cache = modelsDevTestUtils.parseModelsDevData({
    'moonshotai/kimi-k3.1-pro': {
      name: 'Kimi K3.1 Pro',
      reasoning: true,
      limit: { context: 1_048_576, output: 1_048_576 },
    },
    'moonshotai/kimi-k2.8-preview': {
      name: 'Kimi K2.8 Preview',
      limit: { context: 1_048_576, output: 32_768 },
    },
    'zhipuai/glm-5.4': {
      name: 'GLM-5.4',
      limit: { context: 1_000_000, output: 131_072 },
    },
  })

  it('leaves lookups unchanged when no alias applies', () => {
    expect(lookupModelsDevData('glm-5.4', cache, { 'k3.1-pro': 'moonshotai/kimi-k3.1-pro' })?.id).toBe('zhipuai/glm-5.4')
    expect(lookupModelsDevData('k3.1-pro', cache, {})).toBeUndefined()
    expect(lookupModelsDevData('k3.1-pro', cache)).toBeUndefined()
  })

  it('looks up a plan-specific alias under its catalog key', () => {
    const aliases = {
      'k3.1-pro': 'moonshotai/kimi-k3.1-pro',
      'kimi-for-coding': 'moonshotai/kimi-k2.8-preview',
    }

    expect(lookupModelsDevData('k3.1-pro', cache, aliases)).toEqual(expect.objectContaining({
      id: 'moonshotai/kimi-k3.1-pro',
      limit: { context: 1_048_576, input: undefined, output: 1_048_576 },
    }))
    expect(lookupModelsDevData('kimi-for-coding', cache, aliases)?.limit.output).toBe(32_768)
  })

  it('resolves an alias given as a bare model id through the normal matching rules', () => {
    expect(lookupModelsDevData('k3.1-pro', cache, { 'k3.1-pro': 'kimi-k3.1-pro' })?.id).toBe('moonshotai/kimi-k3.1-pro')
  })

  it('does not fall back to the original id when the aliased key is not in the catalog', () => {
    const aliases = { 'glm-5.4': 'zhipuai/glm-9.9' }

    expect(lookupModelsDevData('glm-5.4', cache, aliases)).toBeUndefined()
  })

  it('matches aliases exactly, then against the id with a :tag suffix removed', () => {
    const aliases = { 'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro' }

    expect(resolveModelInfoAlias('kimi-k3.1-pro', aliases)).toBe('moonshotai/kimi-k3.1-pro')
    expect(resolveModelInfoAlias('kimi-k3.1-pro:latest', aliases)).toBe('moonshotai/kimi-k3.1-pro')
    expect(resolveModelInfoAlias('Kimi-K3.1-Pro', aliases)).toBeUndefined()
    expect(resolveModelInfoAlias('constructor', aliases)).toBeUndefined()
    expect(resolveModelInfoAlias('kimi-k3.1-pro', { 'kimi-k3.1-pro': '' })).toBeUndefined()
    expect(resolveModelInfoAlias('kimi-k3.1-pro', undefined)).toBeUndefined()
  })

  it('strips :tag suffixes that contain dots before matching', () => {
    const cache = modelsDevTestUtils.parseModelsDevData({
      'deepseek/deepseek-r1': { name: 'DeepSeek R1' },
      'qwen/qwen2.5-coder': { name: 'Qwen2.5 Coder' },
    })

    expect(lookupModelsDevData('deepseek-r1:1.5b', cache)?.id).toBe('deepseek/deepseek-r1')
    expect(lookupModelsDevData('qwen2.5-coder:7b-instruct-v0.3-q4_0', cache)?.id).toBe('qwen/qwen2.5-coder')
    expect(lookupModelsDevData('deepseek-r1:latest', cache)?.id).toBe('deepseek/deepseek-r1')
    expect(resolveModelInfoAlias('qwen2.5-coder:1.5b', { 'qwen2.5-coder': 'qwen/qwen2.5-coder' })).toBe('qwen/qwen2.5-coder')
  })
})
