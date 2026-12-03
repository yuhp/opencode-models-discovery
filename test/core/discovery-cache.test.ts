import { describe, expect, it, vi } from 'vitest'
import {
  createDiscoveryCacheEntry,
  discoveryCacheKey,
  isDiscoveryCacheFresh,
  parseDiscoveryCacheEntry,
  readDiscoveryCache,
  serializeModelInfoAliases,
  writeDiscoveryCache,
} from '../../src/core/discovery-cache'

const identity = {
  providerID: 'local/provider',
  baseURL: 'http://127.0.0.1:1234/v1',
  endpoint: '/v1/models',
  modelInfoFormat: 'vllm',
}

describe('shared discovery cache policy', () => {
  it('creates stable provider keys', () => {
    expect(discoveryCacheKey('opencode.models-discovery.v2', identity.providerID))
      .toBe('opencode.models-discovery.v2:provider:local%2Fprovider')
  })

  it('validates identity and TTL', () => {
    const now = Date.parse('2026-10-09T00:00:00.000Z')
    const entry = createDiscoveryCacheEntry(identity, [{ id: 'qwen' }], {}, new Date(now - 1000).toISOString())

    expect(isDiscoveryCacheFresh(entry.fetchedAt, 2, now)).toBe(true)
    expect(parseDiscoveryCacheEntry(entry, identity, 2, now)).toEqual(entry)
    expect(parseDiscoveryCacheEntry(entry, { ...identity, endpoint: '/models' }, 2, now)).toBeUndefined()
    expect(parseDiscoveryCacheEntry(entry, identity, 0, now)).toBeUndefined()
  })

  it('serializes the model-info alias map with normalized key order', () => {
    expect(serializeModelInfoAliases(undefined)).toBeUndefined()
    expect(serializeModelInfoAliases({})).toBeUndefined()
    expect(serializeModelInfoAliases({ b: 'lab/b', a: 'lab/a' }))
      .toBe(serializeModelInfoAliases({ a: 'lab/a', b: 'lab/b' }))
    expect(serializeModelInfoAliases({ b: 'lab/b', a: 'lab/a' })).toBe('[["a","lab/a"],["b","lab/b"]]')
    expect(serializeModelInfoAliases({ a: 'lab/a', b: 'lab/b' })).not.toBe(serializeModelInfoAliases({ a: 'lab/a', b: 'lab/other' }))
  })

  it('invalidates cached enrichments when the model-info alias map changes', () => {
    const now = Date.parse('2026-10-09T00:00:00.000Z')
    const aliased = { ...identity, modelInfoFormat: 'models.dev', modelInfoAliases: serializeModelInfoAliases({ 'k3.1-pro': 'moonshotai/kimi-k3.1-pro' }) }
    const entry = createDiscoveryCacheEntry(aliased, [{ id: 'k3.1-pro' }], { 'k3.1-pro': { limit: { context: 1_048_576, output: 1_048_576 } } }, new Date(now - 1000).toISOString())

    // Same aliases in a different key order still hit.
    expect(parseDiscoveryCacheEntry(entry, { ...aliased, modelInfoAliases: serializeModelInfoAliases({ 'k3.1-pro': 'moonshotai/kimi-k3.1-pro' }) }, 2, now)).toEqual(entry)
    // Different aliases, or removing them, miss.
    expect(parseDiscoveryCacheEntry(entry, { ...aliased, modelInfoAliases: serializeModelInfoAliases({ 'k3.1-pro': 'moonshotai/kimi-k3' }) }, 2, now)).toBeUndefined()
    expect(parseDiscoveryCacheEntry(entry, { ...identity, modelInfoFormat: 'models.dev' }, 2, now)).toBeUndefined()
  })

  it('isolates backend failures from cache policy callers', async () => {
    const backend = {
      get: vi.fn().mockRejectedValue(new Error('read failed')),
      set: vi.fn().mockRejectedValue(new Error('write failed')),
    }
    expect(await readDiscoveryCache(backend, 'key', identity, 60)).toBeUndefined()
    expect(await writeDiscoveryCache(backend, 'key', createDiscoveryCacheEntry(identity, [], {}))).toBe(false)
  })
})
