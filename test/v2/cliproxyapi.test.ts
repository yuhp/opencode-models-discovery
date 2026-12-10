import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { discoverInventory } from "../../src/v2/discovery.js"
import { parseProviderDiscoveryOptions } from "../../src/v2/provider-config.js"
import type { JsonValue } from "../../src/core/discovery-cache.js"
import { DEFAULT_MODELS_DEV_URL, modelsDevTestUtils } from "../../src/utils/models-dev-fetcher.js"

const provider = {
  id: "cpa",
  package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL: "https://cpa.example/proxy/v1" },
  apiKey: "gateway-test-key",
}
const listPath = "/proxy/v1/models"
const catalogPath = listPath + "?client_version=0.171.0"

function discovery(modelInfoFormat?: string, modelInfoEndpoint?: string) {
  return new Map([[provider.id, parseProviderDiscoveryOptions({
    enabled: true,
    endpoint: listPath,
    modelInfoFormat,
    modelInfoEndpoint,
    modelInfoAliases: { alias: "openai/reference" },
    cache: { enabled: true },
    models: { excludeRegex: ["^filtered$"] },
    smartModelName: true,
  })!]])
}

describe("V2 CLIProxyAPI model info", () => {
  beforeEach(() => modelsDevTestUtils.resetCache())
  afterEach(() => {
    vi.unstubAllGlobals()
    modelsDevTestUtils.resetCache()
  })

  it("overlays limits and reasoning from exact catalog matches without changing membership", async () => {
    const publicCatalog = vi.fn<typeof fetch>(async () => Response.json({
      "openai/reference": {
        id: "openai/reference",
        name: "Reference Model",
        reasoning: false,
        tool_call: false,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 100_000, input: 90_000, output: 10_000 },
      },
      "openai/fallback": { id: "openai/fallback", limit: { context: 8_000, output: 40_000 } },
      "openai/empty": { id: "openai/empty", reasoning: false },
      "openai/disabled": { id: "openai/disabled", reasoning: true },
    }))
    vi.stubGlobal("fetch", publicCatalog)

    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (url === "https://cpa.example" + listPath) {
        return Response.json({
          data: [
            { id: "alias" },
            { id: "fallback", max_output_tokens: 50_000 },
            { id: "output-only" },
            { id: "empty" },
            { id: "disabled" },
            { id: "duplicate", context_length: 12_000 },
            { id: "similar", context_length: 8_000 },
            { id: "filtered" },
          ],
        })
      }
      expect(url).toBe("https://cpa.example" + catalogPath)
      return Response.json({
        models: [
          {
            slug: "alias",
            context_window: 64_000,
            max_context_window: 128_000,
            max_tokens: 20_000,
            multi_agent_reasoning_effort: "xhigh",
            supported_reasoning_levels: ["xhigh", "max", "ultra", "persistent"].map(effort => ({ effort })),
          },
          { slug: "fallback", context_window: 0, max_context_window: 100_000, max_tokens: "80000" },
          { slug: "output-only", max_tokens: 16_384 },
          { slug: "empty", thinking_supported: true, supported_reasoning_levels: [] },
          { slug: "disabled", thinking_supported: false, supported_reasoning_levels: [{ effort: "high" }] },
          { slug: "duplicate", context_window: 4_000 },
          { slug: "duplicate", context_window: 6_000 },
          { slug: "Similar", context_window: 4_000 },
          { slug: "filtered", context_window: 4_000 },
          { slug: "catalog-only", context_window: 4_000 },
        ],
      })
    })

    const cache = new Map<string, JsonValue>()
    const storage = {
      get: async (key: string) => cache.get(key),
      set: async (key: string, value: JsonValue) => { cache.set(key, value) },
    }
    const options = discovery("cliproxyapi", catalogPath)
    const inventory = await discoverInventory([provider], options, fetcher, storage)
    const cached = await discoverInventory([provider], options, fetcher, storage)
    expect(cached).toEqual(inventory)
    const models = inventory.get(provider.id)!
    expect([...models.keys()]).toEqual(["alias", "fallback", "output-only", "empty", "disabled", "duplicate", "similar"])
    expect(fetcher).toHaveBeenCalledTimes(2)
    for (const [, request] of fetcher.mock.calls) {
      expect(new Headers(request?.headers).get("authorization")).toBe("Bearer gateway-test-key")
    }
    expect(fetcher.mock.calls[1]?.[1]?.redirect).toBe("error")
    expect(publicCatalog).toHaveBeenCalledExactlyOnceWith(DEFAULT_MODELS_DEV_URL, expect.not.objectContaining({ headers: expect.anything() }))

    expect(models.get("alias")).toMatchObject({
      name: "Reference Model",
      reasoning: true,
      limit: { context: 64_000, input: 64_000, output: 20_000 },
      capabilities: { tools: false, input: ["text", "image"] },
      variants: [
        { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
        { id: "max", settings: { reasoningEffort: "max" } },
        { id: "ultra", settings: { reasoningEffort: "xhigh" } },
        { id: "persistent", settings: { reasoningEffort: "disabled" } },
      ],
    })
    expect(models.get("fallback")?.limit).toEqual({ context: 100_000, output: 50_000 })
    expect(models.get("output-only")?.limit).toEqual({ context: 200_000, output: 16_384 })
    expect(models.get("empty")).toMatchObject({ reasoning: true, variants: [] })
    expect(models.get("disabled")).not.toHaveProperty("reasoning")
    expect(models.get("disabled")).not.toHaveProperty("variants")
    expect(models.get("duplicate")?.limit.context).toBe(12_000)
    expect(models.get("similar")?.limit.context).toBe(8_000)
  })

  it.each([
    [undefined, 1],
    [listPath, 1],
    ["https://different-origin.example/v1/models?client_version=0.171.0", 1],
    [catalogPath, 2],
  ] as const)("uses models.dev when the catalog is unavailable (%s)", async (endpoint, expectedRequests) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json({
      "openai/reference": { id: "openai/reference", limit: { context: 32_000, output: 8_192 } },
    })))
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => Response.json({ data: [{ id: "alias" }] }))
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
    const logger = { warn: vi.fn() }

    const inventory = await discoverInventory([provider], discovery("cliproxyapi", endpoint), fetcher, undefined, { logger })

    expect(fetcher).toHaveBeenCalledTimes(expectedRequests)
    expect(inventory.get(provider.id)?.get("alias")?.limit).toEqual({ context: 32_000, output: 8_192 })
  })

  it("does not request the catalog for generic discovery", async () => {
    const publicCatalog = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", publicCatalog)
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: "alias" }] }))

    const inventory = await discoverInventory([provider], discovery(undefined, catalogPath), fetcher)

    expect(inventory.get(provider.id)?.get("alias")?.limit).toEqual({ context: 200_000, output: 32_000 })
    expect(fetcher).toHaveBeenCalledExactlyOnceWith("https://cpa.example" + listPath, expect.anything())
    expect(publicCatalog).not.toHaveBeenCalled()
  })

  it.each([
    [["low", "high", "xhigh", "ultra", "persistent"], undefined, "xhigh"],
    [["low", "high", "ultra", "persistent"], "persistent", "high"],
    [["ultra", "persistent"], undefined, "medium"],
  ] as const)("never resolves ultra to persistent/disabled (%j, override=%s)", async (levels, override, expectedUltra) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json({})))
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => Response.json({ data: [{ id: "m" }] }))
      .mockImplementationOnce(async () => Response.json({
        models: [{
          slug: "m",
          ...(override ? { multi_agent_reasoning_effort: override } : {}),
          supported_reasoning_levels: levels.map(effort => ({ effort })),
        }],
      }))

    const inventory = await discoverInventory([provider], discovery("cliproxyapi", catalogPath), fetcher)
    const variants = inventory.get(provider.id)?.get("m")?.variants

    expect(variants?.find(v => v.id === "ultra")?.settings).toEqual({ reasoningEffort: expectedUltra })
    expect(variants?.find(v => v.id === "persistent")?.settings).toEqual({ reasoningEffort: "disabled" })
  })
})
