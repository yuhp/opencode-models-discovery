import { describe, expect, it, vi } from "vitest"
import { discoverInventory } from "../../src/v2/discovery.js"
import { parseProviderDiscoveryOptions } from "../../src/v2/provider-config.js"
import { createProviderController } from "../../src/v2/catalog.js"
import type { JsonValue } from "../../src/core/discovery-cache.js"

const options = new Map([["local", parseProviderDiscoveryOptions({
  enabled: true,
  smartModelName: true,
  models: {
    includeBy: [{ field: "id", match: "^qwen" }],
    excludeRegex: ["vision"],
  },
})!]])

describe("V2 provider discovery", () => {
  it.each([
    { endpoint: "/local/v1/models", id: "Qwen4-35B-A3B", efforts: ["off", "low", "high", "xhigh"] },
    { endpoint: "/codex/v1/models", id: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  ])("publishes and caches gproxy variants advertised by $endpoint", async ({ endpoint, id, efforts }) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      data: [{ id, thinking_supported: true }],
      models: [
        { slug: id, supported_reasoning_levels: efforts.map(effort => ({ effort })) },
        { slug: "catalog-only", supported_reasoning_levels: ["low"] },
      ],
    }))
    const provider = {
      id: "gproxy",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://gproxy.example/v1" },
    }
    const discovery = new Map([[provider.id, parseProviderDiscoveryOptions({
      enabled: true,
      endpoint,
      modelInfoFormat: "gproxy",
      cache: { enabled: true },
    })!]])
    const cache = new Map<string, JsonValue>()
    const storage = {
      get: async (key: string) => cache.get(key),
      set: async (key: string, value: JsonValue) => { cache.set(key, value) },
    }

    const inventory = await discoverInventory([provider], discovery, fetcher, storage)
    const cached = await discoverInventory([provider], discovery, fetcher, storage)
    expect(cached).toEqual(inventory)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(`https://gproxy.example${endpoint}`, expect.any(Object))

    const controller = createProviderController(
      { provider: { reload: vi.fn() } } as never,
      [provider],
      providerID => `integration.${providerID}`,
    )
    const set = vi.fn()
    await controller.replaceInventory(cached)
    controller.transform({
      get: vi.fn().mockReturnValue({ provider: { integrationID: "integration.gproxy" }, models: new Map() }),
      models: { set },
    } as never)

    expect(set).toHaveBeenCalledExactlyOnceWith(provider.id, [expect.objectContaining({
      id,
      variants: efforts.map(effort => ({ id: effort, settings: { reasoningEffort: effort } })),
    })])

    const refreshed = await discoverInventory([provider], discovery, fetcher, storage, { force: true })
    expect(refreshed).toEqual(inventory)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it("persists raw models in storage and reprocesses them on a fresh cache hit", async () => {
    const cache = new Map<string, unknown>()
    const storage = {
      get: vi.fn(async (key: string) => cache.get(key)),
      set: vi.fn(async (key: string, value: unknown) => { cache.set(key, value) }),
    }
    const cachedOptions = new Map([[
      "local",
      parseProviderDiscoveryOptions({ enabled: true, smartModelName: true, cache: { enabled: true }, models: { excludeRegex: ["vision"] } })!,
    ]])
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "qwen/qwen3" }, { id: "qwen-vision" }] }),
    })
    const provider = {
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1234/v1" },
    }

    const first = await discoverInventory([provider], cachedOptions, fetcher, storage)
    const second = await discoverInventory([provider], cachedOptions, fetcher, storage)

    expect(first.get("local")?.get("qwen/qwen3")?.name).toBe("Qwen3")
    expect(first.get("local")?.has("qwen-vision")).toBe(false)
    expect(second).toEqual(first)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(storage.set).toHaveBeenCalledTimes(1)

    const changedOptions = new Map([[
      "local",
      parseProviderDiscoveryOptions({ enabled: true, smartModelName: true, cache: { enabled: true } })!,
    ]])
    const changed = await discoverInventory([provider], changedOptions, fetcher, storage)
    expect(changed.get("local")?.has("qwen-vision")).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("discovers, filters, and maps OpenAI-compatible models", async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: "qwen-coder" },
          { id: "qwen-vision" },
          { id: "text-embedding-3-small" },
          { id: "other-model" },
        ],
      }),
    })

    const inventory = await discoverInventory([{
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1234/v1", apiKey: "example-test-key" },
    }], options, fetcher)

    expect(fetcher).toHaveBeenCalledWith("http://127.0.0.1:1234/v1/models", expect.objectContaining({
      headers: expect.any(Object),
    }))
    expect(inventory.get("local")).toEqual(new Map([["qwen-coder", expect.objectContaining({
      id: "qwen-coder",
      modelID: "qwen-coder",
      name: "Qwen Coder",
    })]]))
  })

  it("disambiguates colliding smart model names with their owners", async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: "github-copilot/gpt-5.6-sol" },
          { id: "openai/gpt-5.6-sol" },
          { id: "qwen/qwen3-30b" },
        ],
      }),
    })

    const inventory = await discoverInventory([{
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1234/v1" },
    }], new Map([[
      "local",
      parseProviderDiscoveryOptions({ enabled: true, smartModelName: true })!,
    ]]), fetcher)

    expect(inventory.get("local")?.get("github-copilot/gpt-5.6-sol")?.name).toBe("GPT 5.6 Sol (Github Copilot)")
    expect(inventory.get("local")?.get("openai/gpt-5.6-sol")?.name).toBe("GPT 5.6 Sol (Openai)")
    expect(inventory.get("local")?.get("qwen/qwen3-30b")?.name).toBe("Qwen3 30B")
  })

  it("prefers an ephemeral managed credential over settings.apiKey", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) })

    await discoverInventory([{
      id: "local",
      package: "@opencode/ai/providers/openai-compatible",
      apiKey: "example-managed-key",
      settings: { baseURL: "http://127.0.0.1:1234/v1", apiKey: "example-configured-key" },
    }], options, fetcher)

    expect(fetcher).toHaveBeenCalledWith("http://127.0.0.1:1234/v1/models", expect.objectContaining({
      headers: expect.any(Object),
    }))
  })

  it("discovers models from an anthropic provider package when explicitly enabled", async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "claude-sonnet" }] }),
    })

    const inventory = await discoverInventory([{
      id: "anthropic",
      package: "@opencode/ai/providers/anthropic",
      settings: { baseURL: "http://127.0.0.1:1234/v1" },
    }], new Map([[
      "anthropic",
      parseProviderDiscoveryOptions({ enabled: true })!,
    ]]), fetcher)

    expect(fetcher).toHaveBeenCalledWith("http://127.0.0.1:1234/v1/models", expect.objectContaining({
      headers: expect.any(Object),
    }))
    expect(inventory.get("anthropic")?.get("claude-sonnet")?.modelID).toBe("claude-sonnet")
  })

  it("continues discovery when another provider fails", async () => {
    const providerOptions = new Map(options)
    providerOptions.set("unavailable", parseProviderDiscoveryOptions({ enabled: true })!)
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "qwen-available" }] }) })

    const inventory = await discoverInventory([
       { id: "unavailable", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "http://127.0.0.1:9000/v1" } },
       { id: "local", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "http://127.0.0.1:1234/v1" } },
    ], providerOptions, fetcher)

    expect(inventory.has("unavailable")).toBe(false)
    expect(inventory.get("local")?.get("qwen-available")?.modelID).toBe("qwen-available")
  })

  it("logs helpful warning when models request fails with non-ok status", async () => {
    const logger = { warn: vi.fn() }
    const fetcher = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      statusText: "Not Found",
    })

    const inventory = await discoverInventory([
      { id: "my-provider", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://example.com/api" } },
    ], new Map([
      ["my-provider", parseProviderDiscoveryOptions({ enabled: true, endpoint: "/models" })!],
    ]), fetcher, undefined, { logger })

    expect(inventory.has("my-provider")).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(
      'Model discovery request failed for provider "my-provider"',
      expect.objectContaining({
        provider: "my-provider",
        url: "https://example.com/models",
        status: 404,
        statusText: "Not Found",
      }),
    )
  })

  it("logs warning when models endpoint returns non-array data payload", async () => {
    const logger = { warn: vi.fn() }
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ error: "Endpoint not supported" }),
    })

    const inventory = await discoverInventory([
      { id: "my-provider", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://example.com/api" } },
    ], new Map([
      ["my-provider", parseProviderDiscoveryOptions({ enabled: true, endpoint: "/models" })!],
    ]), fetcher, undefined, { logger })

    expect(inventory.has("my-provider")).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(
      'Model discovery returned invalid payload for provider "my-provider": expected array in "data" property',
      expect.objectContaining({
        provider: "my-provider",
        url: "https://example.com/models",
      }),
    )
  })

  it("logs warning when models endpoint throws network error", async () => {
    const logger = { warn: vi.fn() }
    const fetcher = vi.fn().mockRejectedValue(new Error("fetch failed: connection refused"))

    const inventory = await discoverInventory([
      { id: "my-provider", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://example.com/api" } },
    ], new Map([
      ["my-provider", parseProviderDiscoveryOptions({ enabled: true })!],
    ]), fetcher, undefined, { logger })

    expect(inventory.has("my-provider")).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(
      'Model discovery error for provider "my-provider"',
      expect.objectContaining({
        provider: "my-provider",
        url: "https://example.com/v1/models",
        error: "fetch failed: connection refused",
      }),
    )
  })

  it("calls onFailure when models request fails with 401 Unauthorized", async () => {
    const onFailure = vi.fn()
    const fetcher = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
    })

    const inventory = await discoverInventory([
      { id: "auth-fail", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://example.com/api" } },
    ], new Map([
      ["auth-fail", parseProviderDiscoveryOptions({ enabled: true, endpoint: "/models" })!],
    ]), fetcher, undefined, { onFailure })

    expect(inventory.has("auth-fail")).toBe(false)
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({
      providerID: "auth-fail",
      status: 401,
      statusText: "Unauthorized",
      isAuthError: true,
      message: "Authentication failed (HTTP 401 Unauthorized). Please verify the API key.",
    }))
  })

  it("calls onFailure when models endpoint returns invalid payload", async () => {
    const onFailure = vi.fn()
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ error: "Endpoint not supported" }),
    })

    await discoverInventory([
      { id: "invalid-payload", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://example.com/api" } },
    ], new Map([
      ["invalid-payload", parseProviderDiscoveryOptions({ enabled: true, endpoint: "/models" })!],
    ]), fetcher, undefined, { onFailure })

    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({
      providerID: "invalid-payload",
      message: 'Invalid response payload: expected array in "data" property',
    }))
  })

  it("calls onFailure when models request throws network error", async () => {
    const onFailure = vi.fn()
    const fetcher = vi.fn().mockRejectedValue(new Error("fetch failed"))

    await discoverInventory([
      { id: "network-fail", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://example.com/api" } },
    ], new Map([
      ["network-fail", parseProviderDiscoveryOptions({ enabled: true, endpoint: "/models" })!],
    ]), fetcher, undefined, { onFailure })

    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({
      providerID: "network-fail",
      message: "fetch failed",
    }))
  })

  it("parses modelInfoAliases, dropping malformed entries", () => {
    const parsed = parseProviderDiscoveryOptions({
      enabled: true,
      modelInfoFormat: "models.dev",
      modelInfoAliases: {
        "k3.1-pro": " moonshotai/kimi-k3.1-pro ",
        "kimi-for-coding": "moonshotai/kimi-k2.8-preview",
        "": "moonshotai/ignored",
        "bad-number": 42,
        "bad-blank": "   ",
      },
    })!

    expect(parsed.modelInfoAliases).toEqual({
      "k3.1-pro": "moonshotai/kimi-k3.1-pro",
      "kimi-for-coding": "moonshotai/kimi-k2.8-preview",
    })

    expect(parseProviderDiscoveryOptions({ enabled: true, modelInfoAliases: "nope" })!.modelInfoAliases).toBeUndefined()
    expect(parseProviderDiscoveryOptions({ enabled: true, modelInfoAliases: {} })!.modelInfoAliases).toBeUndefined()
    expect(parseProviderDiscoveryOptions({ enabled: true })!.modelInfoAliases).toBeUndefined()
  })

  it("stops discovery without falling back to settings.apiKey when an identity provider has no usable token", async () => {
    const onFailure = vi.fn()
    const fetcher = vi.fn()

    const inventory = await discoverInventory([
      {
        id: "sso-gateway",
        package: "@opencode/ai/providers/openai-compatible",
        identity: "company-okta",
        settings: { baseURL: "https://gateway.example.com/v1", apiKey: "sk-must-not-be-used" },
      },
    ], new Map([
      ["sso-gateway", parseProviderDiscoveryOptions({ enabled: true })!],
    ]), fetcher, undefined, { onFailure })

    expect(inventory.has("sso-gateway")).toBe(false)
    expect(fetcher).not.toHaveBeenCalled()
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({
      providerID: "sso-gateway",
      isAuthError: true,
    }))
  })

  it("does not forward authorization headers to a cross-origin modelInfoEndpoint", async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, auth: headers.get("authorization") })
      if (url.includes("metadata.other.example")) {
        return { ok: true, json: async () => ({ data: [] }) } as Response
      }
      return { ok: true, json: async () => ({ data: [{ id: "m1" }] }) } as Response
    })

    await discoverInventory([
      {
        id: "sso-gateway",
        package: "@opencode/ai/providers/openai-compatible",
        identity: "company-okta",
        apiKey: "okta-id-token",
        settings: { baseURL: "https://gateway.example.com/v1" },
      },
    ], new Map([
      ["sso-gateway", parseProviderDiscoveryOptions({
        enabled: true,
        modelInfoFormat: "litellm",
        modelInfoEndpoint: "https://metadata.other.example/v1/model/info",
      })!],
    ]), fetcher as unknown as typeof fetch)

    const gatewayCall = calls.find((c) => c.url.startsWith("https://gateway.example.com/"))
    const otherOriginCall = calls.find((c) => c.url.startsWith("https://metadata.other.example/"))
    expect(gatewayCall?.auth).toBe("Bearer okta-id-token")
    expect(otherOriginCall).toBeDefined()
    expect(otherOriginCall?.auth).toBeNull()
  })

  it("invalidates cached inventory when the active connectionID changes without storing raw tokens", async () => {
    const store = new Map<string, unknown>()
    const storage = {
      get: vi.fn(async (key: string) => store.get(key) as never),
      set: vi.fn(async (key: string, value: unknown) => { store.set(key, value) }),
    }
    const options = new Map([
      ["sso-gateway", parseProviderDiscoveryOptions({ enabled: true, cache: { enabled: true, ttlSeconds: 3600 } })!],
    ])
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "account-a-model" }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "account-b-model" }] }) })

    const invA = await discoverInventory([
      {
        id: "sso-gateway",
        package: "@opencode/ai/providers/openai-compatible",
        identity: "company-okta",
        connectionID: "cred-account-a",
        apiKey: "secret-token-a",
        settings: { baseURL: "https://gateway.example.com/v1" },
      },
    ], options, fetcher, storage)

    expect([...invA.get("sso-gateway")!.keys()]).toEqual(["account-a-model"])
    expect(JSON.stringify([...store.values()])).not.toContain("secret-token-a")

    // Switching to account B must miss the cache and fetch account B's models
    const invB = await discoverInventory([
      {
        id: "sso-gateway",
        package: "@opencode/ai/providers/openai-compatible",
        identity: "company-okta",
        connectionID: "cred-account-b",
        apiKey: "secret-token-b",
        settings: { baseURL: "https://gateway.example.com/v1" },
      },
    ], options, fetcher, storage)

    expect([...invB.get("sso-gateway")!.keys()]).toEqual(["account-b-model"])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(JSON.stringify([...store.values()])).not.toContain("secret-token-b")
  })

  it("degrades gracefully to unenriched discovery when modelInfoEndpoint is malformed", async () => {
    const onFailure = vi.fn()
    const warn = vi.fn()
    const fetcher = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ id: "m1" }] }),
    }) as Response)

    const inventory = await discoverInventory([
      {
        id: "sso-gateway",
        package: "@opencode/ai/providers/openai-compatible",
        identity: "company-okta",
        apiKey: "okta-id-token",
        settings: { baseURL: "https://gateway.example.com/v1" },
      },
    ], new Map([
      ["sso-gateway", parseProviderDiscoveryOptions({
        enabled: true,
        modelInfoFormat: "litellm",
        modelInfoEndpoint: "//[",
      })!],
    ]), fetcher as unknown as typeof fetch, undefined, {
      onFailure,
      logger: { warn },
    })

    expect([...inventory.get("sso-gateway")!.keys()]).toEqual(["m1"])
    expect(onFailure).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith("Provider model info discovery failed", expect.objectContaining({
      provider: "sso-gateway",
      endpoint: "//[",
    }))
  })
})
