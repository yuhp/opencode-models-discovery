import { describe, expect, it, vi } from "vitest"
import { createDiscoveryCacheEntry, discoveryCacheKey, writeDiscoveryCache, type JsonValue } from "../../src/core/discovery-cache.js"
import { discoverInventory } from "../../src/v2/discovery.js"
import { parseProviderDiscoveryOptions } from "../../src/v2/provider-config.js"
import { ModelInfoFormat } from "../../src/types/plugin-config.js"
import { modelsDevTestUtils } from "../../src/utils/models-dev-fetcher.js"

describe("V2 provider discovery with metadata enrichment", () => {
  it("enriches models using bifrost inline metadata", async () => {
    const options = new Map([
      ["local", parseProviderDiscoveryOptions({
        enabled: true,
        smartModelName: true,
        modelInfoFormat: ModelInfoFormat.Bifrost,
      })!],
    ])

    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{
          id: "bifrost-chat",
          context_length: 64_000,
          max_output_tokens: 8_192,
          architecture: {
            input_modalities: ["text", "image"],
          },
          supports_reasoning: true,
        }],
      }),
    })

    const inventory = await discoverInventory([{
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1234/v1" },
    }], options, fetcher as unknown as typeof fetch)

    const model = inventory.get("local")?.get("bifrost-chat")
    expect(model).toBeDefined()
    expect(model?.limit.context).toBe(64_000)
    expect(model?.limit.output).toBe(8_192)
    expect(model?.capabilities.input).toContain("image")
    expect((model as any).reasoning).toBe(true)
  })

  it("preserves Bifrost limits reported without context, including in a pre-upgrade cache", async () => {
    const provider = {
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1234/v1" },
    }
    const options = new Map([
      [provider.id, parseProviderDiscoveryOptions({
        enabled: true,
        modelInfoFormat: ModelInfoFormat.Bifrost,
        cache: { enabled: true },
      })!],
    ])
    const rawModels = [
      { id: "nvidia_nim/meta/muse-glimmer-30b", max_output_tokens: 16_384 },
      { id: "bifrost-input-only", max_input_tokens: 64_000 },
      { id: "bifrost-small-context", context_length: 8_000, max_output_tokens: 16_384 },
    ]
    const fetcher = vi.fn(async () => Response.json({ data: rawModels }))
    const cache = new Map<string, JsonValue>()
    const storage = {
      get: async (key: string) => cache.get(key),
      set: async (key: string, value: JsonValue) => { cache.set(key, value) },
    }

    await writeDiscoveryCache(storage, discoveryCacheKey("opencode.models-discovery.v2", provider.id), createDiscoveryCacheEntry({
      providerID: provider.id,
      baseURL: provider.settings.baseURL,
      endpoint: "/v1/models",
      modelInfoFormat: ModelInfoFormat.Bifrost,
    }, rawModels, {
      "nvidia_nim/meta/muse-glimmer-30b": {},
      "bifrost-input-only": {},
      "bifrost-small-context": { limit: { context: 8_000, output: 16_384 } },
    }))

    const upgraded = await discoverInventory([provider], options, fetcher, storage)
    expect(fetcher).not.toHaveBeenCalled()

    const refreshed = await discoverInventory([provider], options, fetcher, storage, { force: true })
    const cached = await discoverInventory([provider], options, fetcher, storage)

    const models = upgraded.get(provider.id)
    expect(models?.get("nvidia_nim/meta/muse-glimmer-30b")?.limit).toEqual({ context: 200_000, output: 16_384 })
    expect(models?.get("bifrost-input-only")?.limit).toEqual({ context: 200_000, input: 64_000, output: 32_000 })
    expect(models?.get("bifrost-small-context")?.limit).toEqual({ context: 8_000, output: 8_000 })
    expect(refreshed).toEqual(upgraded)
    expect(cached).toEqual(refreshed)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it("uses current OmniRoute filters and metadata on a cache hit", async () => {
    const provider = {
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1234/v1" },
    }
    const options = (filterNonChat: boolean) => new Map([
      [provider.id, parseProviderDiscoveryOptions({
        enabled: true,
        filterNonChat,
        modelInfoFormat: ModelInfoFormat.OmniRoute,
        cache: { enabled: true },
      })!],
    ])
    const fetcher = vi.fn(async () => Response.json({
      data: [{ id: "ranker", mode: "rerank", context_length: 8_192, input_modalities: ["text", "image"] }],
    }))
    const cache = new Map<string, JsonValue>()
    const storage = {
      get: async (key: string) => cache.get(key),
      set: async (key: string, value: JsonValue) => { cache.set(key, value) },
    }

    const filtered = await discoverInventory([provider], options(true), fetcher, storage)
    expect(filtered.get(provider.id)?.has("ranker")).toBe(false)

    const cached = await discoverInventory([provider], options(false), fetcher, storage)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(cached.get(provider.id)?.get("ranker")).toMatchObject({
      limit: { context: 8_192 },
      capabilities: { input: ["text", "image"] },
    })

    const refreshed = await discoverInventory([provider], options(false), fetcher, storage, { force: true })
    const filteredAgain = await discoverInventory([provider], options(true), fetcher, storage)
    expect(cached).toEqual(refreshed)
    expect(filteredAgain).toEqual(filtered)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it("enriches Gproxy Codex-channel models inline without a second catalog request", async () => {
    const options = new Map([
      ["local", parseProviderDiscoveryOptions({
        enabled: true,
        smartModelName: true,
        modelInfoFormat: ModelInfoFormat.Gproxy,
      })!],
    ])

    const fetcher = vi.fn(async (url: string) => {
      // The Codex channel already returns OpenAI-style inline metadata, so the
      // only request is the provider model list; no second /v1/models call.
      return {
        ok: true,
        json: async () => ({
          object: "list",
          data: [{
            id: "gpt-6-astra",
            display_name: "Astra",
            context_window: 272_000,
            max_context_window: 272_000,
            max_output_tokens: 4_000,
            input_modalities: ["text", "image"],
            supported_reasoning_levels: [{ effort: "xhigh", description: "More reasoning" }],
          }],
        }),
      } as Response
    })

    const inventory = await discoverInventory([{
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1234/v1" },
    }], options, fetcher as unknown as typeof fetch)

    // Exactly one request total: the provider model list only.
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith("http://127.0.0.1:1234/v1/models", expect.anything())

    const model = inventory.get("local")?.get("gpt-6-astra")
    expect(model).toBeDefined()
    expect(model?.limit.context).toBe(272_000)
    expect(model?.limit.output).toBe(4_000)
    expect(model?.name).toBe("Astra")
    expect(model?.capabilities.input).toContain("image")
    expect(model?.reasoning).toBe(true)
    expect(model?.variants).toEqual([
      { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
    ])
  })

  it("enriches Ollama models from /api/show after the model list is known", async () => {
    const options = new Map([
      ["local", parseProviderDiscoveryOptions({
        enabled: true,
        smartModelName: true,
        modelInfoFormat: ModelInfoFormat.Ollama,
      })!],
    ])

    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/models")) {
        return {
          ok: true,
          json: async () => ({
            data: [
              { id: "gemma4-e2b" },
              { id: "nomic-text" },
            ],
          }),
        } as Response
      }

      const model = JSON.parse(String(init?.body)).model
      if (model === "gemma4-e2b") {
        return {
          ok: true,
          json: async () => ({
            details: { family: "gemma4" },
            parameters: "num_ctx 131072",
            model_info: {
              "general.architecture": "gemma4",
              "gemma4.context_length": 131072,
            },
            capabilities: ["completion", "vision", "tools", "thinking"],
          }),
        } as Response
      }
      return {
        ok: true,
        json: async () => ({
          parameters: "num_ctx 2048",
          capabilities: ["embedding"],
        }),
      } as Response
    })

    const inventory = await discoverInventory([{
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:11434/v1" },
    }], options, fetcher as unknown as typeof fetch)

    expect(fetcher).toHaveBeenCalledWith("http://127.0.0.1:11434/api/show", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ model: "gemma4-e2b" }),
    }))

    const models = inventory.get("local")!
    expect(models.has("nomic-text")).toBe(false)
    expect(models.get("gemma4-e2b")).toMatchObject({
      limit: { context: 131_072, output: 32_000 },
      capabilities: { input: ["text", "image"], output: ["text"] },
      reasoning: true,
    })
  })

  it("keeps default limits when every Ollama /api/show request fails", async () => {
    const options = new Map([
      ["local", parseProviderDiscoveryOptions({
        enabled: true,
        modelInfoFormat: ModelInfoFormat.Ollama,
      })!],
    ])

    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/models")) {
        return {
          ok: true,
          json: async () => ({ data: [{ id: "gemma4-e2b" }] }),
        } as Response
      }
      return {
        ok: false,
        status: 404,
        json: async () => ({}),
      } as Response
    })

    const inventory = await discoverInventory([{
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:11434/v1" },
    }], options, fetcher as unknown as typeof fetch)

    expect(inventory.get("local")?.get("gemma4-e2b")).toMatchObject({
      limit: { context: 200_000, output: 32_000 },
    })
  })

  it("queries external litellm endpoint and filters non-chat models", async () => {
    const options = new Map([
      ["local", parseProviderDiscoveryOptions({
        enabled: true,
        smartModelName: true,
        modelInfoFormat: ModelInfoFormat.LiteLLM,
        filterNonChat: true,
      })!],
    ])

    const fetcher = vi.fn(async (url: string) => {
      if (url.includes("/model/info")) {
        return {
          ok: true,
          json: async () => ({
            data: [
              { model_name: "chat-gpt", model_info: { max_tokens: 4096, max_input_tokens: 128000, mode: "chat" } },
              { model_name: "text-embed", model_info: { mode: "embedding" } },
            ],
          }),
        } as Response
      }
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: "chat-gpt" },
            { id: "text-embed" },
          ],
        }),
      } as Response
    })

    const inventory = await discoverInventory([{
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1234/v1" },
    }], options, fetcher as unknown as typeof fetch)

    expect(fetcher).toHaveBeenCalledWith(
      "http://127.0.0.1:1234/v1/model/info",
      expect.anything()
    )
    const models = inventory.get("local")!
    expect(models.has("chat-gpt")).toBe(true)
    expect(models.has("text-embed")).toBe(false)
    expect(models.get("chat-gpt")?.limit.context).toBe(128_000)
  })

  it("composes models.dev metadata with AIProxy inline data without sharing provider credentials", async () => {
    modelsDevTestUtils.resetCache()
    const catalogFetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        openai: {
          models: {
            "gpt-6-luna": {
              id: "gpt-6-luna",
              name: "GPT-6 Luna",
              reasoning: true,
              tool_call: true,
              modalities: { input: ["text", "image"], output: ["text"] },
              limit: { context: 1_050_000, input: 922_000, output: 128_000 },
            },
          },
        },
      }),
    })
    vi.stubGlobal("fetch", catalogFetcher)

    const options = new Map([
      ["aiproxy", parseProviderDiscoveryOptions({
        enabled: true,
        smartModelName: true,
        modelInfoFormat: ModelInfoFormat.AIProxy,
      })!],
    ])
    const providerFetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: "gpt-6-luna",
            limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 },
            pricing: { input_per_1m_usd: 0.1, output_per_1m_usd: 0.5 },
            capabilities: { reasoning: true, effort_tiers: ["low", "high", "xhigh", "max"] },
          },
          {
            id: "unlisted-provider-model",
            limits: { max_input_tokens: 16_000, max_output_tokens: 4_000 },
            pricing: { input_per_1m_usd: 0, output_per_1m_usd: 0.25 },
          },
        ],
      }),
    })

    try {
      const inventory = await discoverInventory([{
        id: "aiproxy",
        package: "aisdk:@ai-sdk/openai",
        apiKey: "example-provider-key",
        settings: { baseURL: "https://aiproxy.example/api" },
      }], options, providerFetcher as unknown as typeof fetch)

      expect(catalogFetcher).toHaveBeenCalledTimes(1)
      expect(catalogFetcher.mock.calls[0]?.[1]).not.toHaveProperty("headers")
      const models = inventory.get("aiproxy")!
      expect([...models.keys()]).toEqual(["gpt-6-luna", "unlisted-provider-model"])
      expect(models.get("gpt-6-luna")).toMatchObject({
        name: "GPT-6 Luna",
        reasoning: true,
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        limit: { context: 1_050_000, input: 922_000, output: 128_000 },
        cost: [{ input: 0.1, output: 0.5 }],
        variants: [
          { id: "low", settings: { reasoningEffort: "low" } },
          { id: "high", settings: { reasoningEffort: "high" } },
          { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
          { id: "max", settings: { reasoningEffort: "max" } },
        ],
      })
      expect(models.get("unlisted-provider-model")).toMatchObject({
        limit: { context: 200_000, output: 32_000 },
        cost: [{ input: 0, output: 0.25 }],
      })
    } finally {
      vi.unstubAllGlobals()
      modelsDevTestUtils.resetCache()
    }
  })

  it("keeps AIProxy inline enrichment when models.dev is unavailable", async () => {
    modelsDevTestUtils.resetCache()
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("catalog unavailable")))
    const options = new Map([
      ["aiproxy", parseProviderDiscoveryOptions({ enabled: true, modelInfoFormat: ModelInfoFormat.AIProxy })!],
    ])
    const providerFetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{
          id: "gpt-6-luna",
          pricing: { input_per_1m_usd: 0.1, output_per_1m_usd: 0.5 },
          capabilities: { reasoning: true, effort_tiers: ["xhigh", "max"] },
        }],
      }),
    })

    try {
      const inventory = await discoverInventory([{
        id: "aiproxy",
        package: "aisdk:@ai-sdk/openai",
        settings: { baseURL: "https://aiproxy.example/api" },
      }], options, providerFetcher as unknown as typeof fetch)

      expect(inventory.get("aiproxy")?.get("gpt-6-luna")).toMatchObject({
        cost: [{ input: 0.1, output: 0.5 }],
        variants: [
          { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
          { id: "max", settings: { reasoningEffort: "max" } },
        ],
      })
    } finally {
      vi.unstubAllGlobals()
      modelsDevTestUtils.resetCache()
    }
  })

  it("enriches models.dev declared reasoning variants and preserves them across cache hits without network requests", async () => {
    modelsDevTestUtils.resetCache()
    const catalogCalls: string[] = []
    const catalogFetcher = vi.fn(async (url: string) => {
      catalogCalls.push(url)
      if (url === "https://models.dev/models.json") {
        return Response.json({
          "openai/gpt-6-astra": {
            id: "openai/gpt-6-astra",
            name: "GPT-6 Astra",
            reasoning: true,
          },
          "openai/gpt-simple-thinker": {
            id: "openai/gpt-simple-thinker",
            reasoning: true,
          },
        })
      }
      if (url === "https://models.dev/api.json") {
        return Response.json({
          openai: {
            models: {
              "gpt-6-astra": {
                id: "gpt-6-astra",
                reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
              },
            },
          },
        })
      }
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal("fetch", catalogFetcher)

    const cache = new Map<string, unknown>()
    const storage = {
      get: vi.fn(async (key: string) => cache.get(key)),
      set: vi.fn(async (key: string, value: unknown) => { cache.set(key, value) }),
    }

    const options = new Map([
      ["openai", parseProviderDiscoveryOptions({
        enabled: true,
        smartModelName: true,
        cache: { enabled: true },
        modelInfoFormat: ModelInfoFormat.ModelsDev,
      })!],
    ])

    const providerFetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: "gpt-6-astra" },
          { id: "gpt-simple-thinker" },
        ],
      }),
    })

    const provider = {
      id: "openai",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://api.openai.com/v1" },
    }

    try {
      const first = await discoverInventory([provider], options, providerFetcher as unknown as typeof fetch, storage)
      expect(catalogCalls).toEqual(["https://models.dev/models.json", "https://models.dev/api.json"])

      const astraFirst = first.get("openai")?.get("gpt-6-astra")
      expect(astraFirst?.variants).toEqual([
        { id: "low", settings: { reasoningEffort: "low" } },
        { id: "medium", settings: { reasoningEffort: "medium" } },
        { id: "high", settings: { reasoningEffort: "high" } },
        { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
        { id: "max", settings: { reasoningEffort: "max" } },
      ])
      const simpleFirst = first.get("openai")?.get("gpt-simple-thinker")
      expect(simpleFirst?.variants).toEqual([
        { id: "low", settings: { reasoningEffort: "low" } },
        { id: "medium", settings: { reasoningEffort: "medium" } },
        { id: "high", settings: { reasoningEffort: "high" } },
      ])

      // Clear in-memory catalog reader cache to simulate a fresh process run with persisted cache
      modelsDevTestUtils.resetCache()
      catalogCalls.length = 0

      const second = await discoverInventory([provider], options, providerFetcher as unknown as typeof fetch, storage)
      expect(catalogCalls).toEqual([])
      expect(providerFetcher).toHaveBeenCalledTimes(1)

      const astraSecond = second.get("openai")?.get("gpt-6-astra")
      expect(astraSecond?.variants).toEqual([
        { id: "low", settings: { reasoningEffort: "low" } },
        { id: "medium", settings: { reasoningEffort: "medium" } },
        { id: "high", settings: { reasoningEffort: "high" } },
        { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
        { id: "max", settings: { reasoningEffort: "max" } },
      ])
      const simpleSecond = second.get("openai")?.get("gpt-simple-thinker")
      expect(simpleSecond?.variants).toEqual([
        { id: "low", settings: { reasoningEffort: "low" } },
        { id: "medium", settings: { reasoningEffort: "medium" } },
        { id: "high", settings: { reasoningEffort: "high" } },
      ])
    } finally {
      vi.unstubAllGlobals()
      modelsDevTestUtils.resetCache()
    }
  })

  it("prioritizes gateway provider reasoning effort declarations over upstream provider defaults", async () => {
    modelsDevTestUtils.resetCache()
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "https://models.dev/models.json") {
        return Response.json({
          "openai/gpt-6-astra": { id: "openai/gpt-6-astra", reasoning: true },
        })
      }
      if (url === "https://models.dev/api.json") {
        return Response.json({
          openai: {
            models: {
              "gpt-6-astra": {
                id: "gpt-6-astra",
                reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
              },
            },
          },
          openrouter: {
            models: {
              "openai/gpt-6-astra": {
                id: "openai/gpt-6-astra",
                reasoning_options: [{ type: "effort", values: ["xhigh", "max"] }],
              },
            },
          },
        })
      }
      return new Response(null, { status: 404 })
    }))

    const options = new Map([
      ["openrouter", parseProviderDiscoveryOptions({
        enabled: true,
        modelInfoFormat: ModelInfoFormat.ModelsDev,
      })!],
    ])

    const providerFetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: "openai/gpt-6-astra" }],
      }),
    })

    try {
      const inventory = await discoverInventory([{
        id: "openrouter",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "https://openrouter.ai/api/v1" },
      }], options, providerFetcher as unknown as typeof fetch)

      const model = inventory.get("openrouter")?.get("openai/gpt-6-astra")
      // Should use openrouter's declared efforts (xhigh, max), not openai's default (low, medium, high)
      expect(model?.variants).toEqual([
        { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
        { id: "max", settings: { reasoningEffort: "max" } },
      ])
    } finally {
      vi.unstubAllGlobals()
      modelsDevTestUtils.resetCache()
    }
  })

  it("enriches plan-specific provider ids through modelInfoAliases and invalidates the cache when aliases change", async () => {
    modelsDevTestUtils.resetCache()
    const catalogCalls: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      catalogCalls.push(url)
      if (url === "https://models.dev/models.json") {
        return Response.json({
          "moonshotai/kimi-k3.1-pro": {
            id: "moonshotai/kimi-k3.1-pro",
            name: "Kimi K3.1 Pro",
            limit: { context: 1_048_576, output: 1_048_576 },
          },
          "moonshotai/kimi-k2.8-preview": {
            id: "moonshotai/kimi-k2.8-preview",
            name: "Kimi K2.8 Preview",
            limit: { context: 1_048_576, output: 32_768 },
          },
        })
      }
      return new Response(null, { status: 404 })
    }))

    const cache = new Map<string, unknown>()
    const storage = {
      get: vi.fn(async (key: string) => cache.get(key)),
      set: vi.fn(async (key: string, value: unknown) => { cache.set(key, value) }),
    }
    const providerFetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "k3.1-pro" }, { id: "kimi-for-coding" }, { id: "unknown-model" }] }),
    })
    const provider = {
      id: "kimi-code",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://api.kimi.com/coding/v1" },
    }
    const build = (modelInfoAliases: Record<string, string>) => new Map([
      ["kimi-code", parseProviderDiscoveryOptions({
        enabled: true,
        smartModelName: true,
        cache: { enabled: true },
        modelInfoFormat: ModelInfoFormat.ModelsDev,
        modelInfoAliases,
      })!],
    ])

    try {
      const first = await discoverInventory([provider], build({
        "k3.1-pro": "moonshotai/kimi-k3.1-pro",
        "kimi-for-coding": "moonshotai/kimi-k2.8-preview",
      }), providerFetcher as unknown as typeof fetch, storage)
      const firstModels = first.get("kimi-code")!

      expect(firstModels.get("k3.1-pro")?.limit).toEqual({ context: 1_048_576, output: 1_048_576 })
      expect(firstModels.get("k3.1-pro")?.name).toBe("Kimi K3.1 Pro")
      expect(firstModels.get("kimi-for-coding")?.limit).toEqual({ context: 1_048_576, output: 32_768 })
      // Unaliased ids keep the host default rather than borrowing a catalog entry.
      expect(firstModels.get("unknown-model")?.limit.context).not.toBe(1_048_576)
      expect(storage.set).toHaveBeenCalledTimes(1)

      // Same aliases, different key order: still a cache hit.
      modelsDevTestUtils.resetCache()
      catalogCalls.length = 0
      const reordered = await discoverInventory([provider], build({
        "kimi-for-coding": "moonshotai/kimi-k2.8-preview",
        "k3.1-pro": "moonshotai/kimi-k3.1-pro",
      }), providerFetcher as unknown as typeof fetch, storage)
      expect(reordered.get("kimi-code")).toEqual(firstModels)
      expect(catalogCalls).toEqual([])
      expect(providerFetcher).toHaveBeenCalledTimes(1)

      // Changing an alias invalidates the cached enrichments for the provider.
      const changed = await discoverInventory([provider], build({
        "k3.1-pro": "moonshotai/kimi-k2.8-preview",
        "kimi-for-coding": "moonshotai/kimi-k2.8-preview",
      }), providerFetcher as unknown as typeof fetch, storage)
      expect(catalogCalls).toEqual(["https://models.dev/models.json"])
      expect(providerFetcher).toHaveBeenCalledTimes(2)
      expect(changed.get("kimi-code")?.get("k3.1-pro")?.limit).toEqual({ context: 1_048_576, output: 32_768 })
    } finally {
      vi.unstubAllGlobals()
      modelsDevTestUtils.resetCache()
    }
  })
})
