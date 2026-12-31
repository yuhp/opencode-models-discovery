import { describe, expect, it, vi } from "vitest"
import plugin from "../../src/v2/index.js"
import { createDiscoveryCacheEntry, discoveryCacheKey } from "../../src/core/discovery-cache.js"
import { DiscoveryRpcDefinition, type RpcCacheClearOutput, type RpcCacheInspectOutput, type RpcRefreshOutput, type RpcStatusOutput, type RpcOverrideListOutput } from "../../src/v2/rpc.js"

describe("V2 Cache Operations RPC", () => {
  function createTestSetup(providersList: Array<Record<string, unknown>> = []) {
    const storageStore = new Map<string, unknown>()
    const rpcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {}

    const defaultProviders = providersList.length > 0 ? providersList : [
      {
        id: "provider-a",
        name: "Provider A",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: "http://127.0.0.1:1234/v1",
          modelsDiscovery: {
            enabled: true,
            cache: { enabled: true, ttlSeconds: 3600 },
          },
        },
      },
      {
        id: "provider-b",
        name: "Provider B",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: "http://127.0.0.1:5678/v1",
          modelsDiscovery: {
            enabled: true,
            cache: { enabled: false },
          },
        },
      },
    ]

    const ctx = {
      app: { version: "2.0.14" },
      options: {},
      provider: {
        transform: vi.fn(),
        reload: vi.fn().mockResolvedValue(undefined),
        list: vi.fn().mockResolvedValue({ data: defaultProviders }),
      },
      integration: {
        transform: vi.fn(),
        reload: vi.fn().mockResolvedValue(undefined),
        connection: { active: vi.fn().mockResolvedValue(undefined), resolve: vi.fn() },
      },
      event: {
        subscribe: vi.fn().mockReturnValue({
          async *[Symbol.asyncIterator]() {},
        }),
      },
      tool: { transform: vi.fn() },
      storage: {
        get: vi.fn().mockImplementation(async (key: string) => storageStore.get(key)),
        set: vi.fn().mockImplementation(async (key: string, val: unknown) => {
          storageStore.set(key, val)
        }),
        remove: vi.fn().mockImplementation(async (key: string) => {
          storageStore.delete(key)
        }),
        scan: vi.fn().mockImplementation(async ({ prefix }: { prefix: string }) => ({
          entries: [...storageStore.entries()]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value })),
        })),
      },
      rpc: {
        register: vi.fn().mockImplementation(async (def, handlers) => {
          if (def === DiscoveryRpcDefinition) {
            Object.assign(rpcHandlers, handlers)
          }
        }),
      },
    }

    return { ctx, storageStore, rpcHandlers }
  }

  describe("startup discovery", () => {
    function setupStartup(ageSeconds?: number) {
      const baseURL = "http://127.0.0.1:1234/v1"
      const { ctx, storageStore, rpcHandlers } = createTestSetup([{
        id: "local",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL, modelsDiscovery: { enabled: true, timeoutMs: 1000, cache: { enabled: true } } },
      }])
      const key = discoveryCacheKey("opencode.models-discovery.v2", "local")
      const entry = ageSeconds === undefined ? undefined : createDiscoveryCacheEntry({
        providerID: "local", baseURL, endpoint: "/v1/models",
      }, [{ id: "cached" }], {}, new Date(Date.now() - ageSeconds * 1000).toISOString())
      if (entry) storageStore.set(key, entry)
      let respond!: (response: Response) => void
      const response = new Promise<Response>((resolve) => { respond = resolve })
      const fetcher = vi.spyOn(globalThis, "fetch").mockReturnValue(response)
      return {
        ctx, storageStore, rpcHandlers, key, entry, fetcher,
        finish: (id = "live") => respond({ ok: true, json: async () => ({ data: [{ id }] }) } as Response),
        async models() {
          const status = await rpcHandlers.status!({ providerID: "local", details: true }) as RpcStatusOutput
          return status.providers[0]?.models?.map((model) => model.id)
        },
      }
    }

    function readAuthorization(
      ctx: ReturnType<typeof createTestSetup>["ctx"],
    ) {
      const transform = ctx.provider.transform.mock.calls[0]?.[0]
      expect(transform).toBeTypeOf("function")

      const provider = {
        integrationID: "local",
        headers: {
          authorization: "Bearer previous-key",
          "x-test": "preserved",
        } as Record<string, string>,
      }

      const editor = {
        get: vi.fn(() => ({
          provider,
          models: new Map(),
        })),
        update: vi.fn((
          _id: string,
          update: (draft: typeof provider) => void,
        ) => update(provider)),
        add: vi.fn(),
        models: { set: vi.fn() },
      }

      transform(editor)
      expect(provider.headers["x-test"]).toBe("preserved")
      return provider.headers.authorization
    }

    function expireStartupCache(
      setup: ReturnType<typeof setupStartup>,
    ) {
      if (!setup.entry) {
        throw new Error("Expected an existing cache entry")
      }

      const stale = {
        ...setup.entry,
        fetchedAt: new Date(
          Date.now() - 3_601_000,
        ).toISOString(),
      }

      setup.storageStore.set(setup.key, stale)
      return stale
    }

    it.each(["status", "cacheInspect"] as const)(
      "preserves resolved authorization after %s during startup discovery",
      async (method) => {
        const setup = setupStartup(3600)
        const connection = setup.ctx.integration.connection
        connection.active.mockResolvedValue({
          type: "key",
          id: "local-connection",
        })
        connection.resolve.mockResolvedValue({
          type: "key",
          key: "resolved-test-key",
        })

        const stop = await plugin.setup(setup.ctx as never)
        try {
          expect(readAuthorization(setup.ctx))
            .toBe("Bearer resolved-test-key")

          const before = setup.ctx.provider.reload.mock.calls.length
          const result = await setup.rpcHandlers[method]!({
            providerID: "local",
          })

          expect(JSON.stringify(result))
            .not.toContain("resolved-test-key")
          expect(connection.resolve).toHaveBeenCalledTimes(1)

          setup.finish()

          await vi.waitFor(() => {
            expect(setup.ctx.provider.reload.mock.calls.length)
              .toBeGreaterThan(before)
          })

          expect(readAuthorization(setup.ctx))
            .toBe("Bearer resolved-test-key")
          expect(setup.fetcher).toHaveBeenCalledTimes(1)
          expect(connection.resolve).toHaveBeenCalledTimes(1)
        } finally {
          stop()
          setup.fetcher.mockRestore()
        }
      },
    )

    it("uses rotated credentials and removes revoked authorization after inspection", async () => {
      const setup = setupStartup(60)
      const connection = setup.ctx.integration.connection
      connection.active.mockResolvedValue({
        type: "key",
        id: "local-connection",
      })
      connection.resolve.mockResolvedValue({
        type: "key",
        key: "first-key",
      })

      const stop = await plugin.setup(setup.ctx as never)
      try {
        expect(readAuthorization(setup.ctx))
          .toBe("Bearer first-key")

        await setup.rpcHandlers.status!({ providerID: "local" })
        expect(readAuthorization(setup.ctx))
          .toBe("Bearer first-key")

        connection.resolve.mockResolvedValue({
          type: "key",
          key: "second-key",
        })

        await setup.rpcHandlers.refresh!({ force: false })
        expect(readAuthorization(setup.ctx))
          .toBe("Bearer second-key")

        await setup.rpcHandlers.cacheInspect!({
          providerID: "local",
        })
        expect(readAuthorization(setup.ctx))
          .toBe("Bearer second-key")

        connection.active.mockResolvedValue(undefined)
        setup.fetcher.mockClear()
        await setup.rpcHandlers.refresh!({ force: false })

        expect(readAuthorization(setup.ctx)).toBeUndefined()
        expect(setup.fetcher).not.toHaveBeenCalled()
      } finally {
        stop()
        setup.fetcher.mockRestore()
      }
    })

    it.each([500, 503])(
      "reports HTTP %i while serving stale models on manual refresh",
      async (statusCode) => {
        const setup = setupStartup(60)
        const stop = await plugin.setup(setup.ctx as never)

        try {
          const stale = expireStartupCache(setup)
          const fallbackEntry = { ...stale, rawModels: [{ id: "stale-fallback" }] }
          setup.storageStore.set(setup.key, fallbackEntry)
          setup.ctx.storage.set.mockClear()

          setup.fetcher.mockResolvedValueOnce(
            new Response(null, {
              status: statusCode,
              statusText: "Upstream failure",
            }),
          )

          const result = await setup.rpcHandlers.refresh!({
            force: false,
          }) as RpcRefreshOutput

          expect(result.models).toBe(1)
          expect(result.failures).toHaveLength(1)
          expect(result.failures?.[0]).toMatchObject({
            providerID: "local",
            status: statusCode,
            statusText: "Upstream failure",
            isAuthError: false,
          })

          const status = await setup.rpcHandlers.status!({
            providerID: "local",
            details: true,
          }) as RpcStatusOutput

          expect(status.providers[0]?.error)
            .toMatchObject({
              providerID: "local",
              status: statusCode,
            })

          expect(await setup.models()).toEqual(["cached"])
          expect(setup.storageStore.get(setup.key)).toBe(fallbackEntry)
          expect(setup.ctx.storage.set).not.toHaveBeenCalled()
          expect(setup.fetcher).toHaveBeenCalledTimes(1)
        } finally {
          stop()
          setup.fetcher.mockRestore()
        }
      },
    )

    it("reports a network timeout while retaining stale models", async () => {
      const setup = setupStartup(60)
      const stop = await plugin.setup(setup.ctx as never)

      try {
        const stale = expireStartupCache(setup)

        setup.fetcher.mockRejectedValueOnce(
          new Error("Discovery request timed out"),
        )

        const result = await setup.rpcHandlers.refresh!({
          force: false,
        }) as RpcRefreshOutput

        expect(result.failures).toHaveLength(1)
        expect(result.failures?.[0]).toMatchObject({
          providerID: "local",
          message: "Discovery request timed out",
        })

        expect(await setup.models()).toEqual(["cached"])
        expect(setup.storageStore.get(setup.key)).toBe(stale)
        expect(setup.fetcher).toHaveBeenCalledTimes(1)
      } finally {
        stop()
        setup.fetcher.mockRestore()
      }
    })

    it("reports an invalid discovery payload while retaining stale models", async () => {
      const setup = setupStartup(60)
      const stop = await plugin.setup(setup.ctx as never)

      try {
        const stale = expireStartupCache(setup)

        setup.fetcher.mockResolvedValueOnce(
          new Response(JSON.stringify({ invalid: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        )

        const result = await setup.rpcHandlers.refresh!({
          force: false,
        }) as RpcRefreshOutput

        expect(result.failures).toHaveLength(1)
        expect(result.failures?.[0]?.message)
          .toContain('expected array in "data" property')
        expect(await setup.models()).toEqual(["cached"])
        expect(setup.storageStore.get(setup.key)).toBe(stale)
      } finally {
        stop()
        setup.fetcher.mockRestore()
      }
    })

    it("clears the stale fallback error after a successful refresh", async () => {
      const setup = setupStartup(60)
      const stop = await plugin.setup(setup.ctx as never)

      try {
        const stale = expireStartupCache(setup)

        setup.fetcher
          .mockResolvedValueOnce(
            new Response(null, { status: 503 }),
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({
              data: [{ id: "recovered" }],
            }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          )

        const failed = await setup.rpcHandlers.refresh!({
          force: false,
        }) as RpcRefreshOutput

        expect(failed.failures?.[0]?.status).toBe(503)
        expect(await setup.models()).toEqual(["cached"])
        expect(setup.storageStore.get(setup.key)).toBe(stale)

        const recovered = await setup.rpcHandlers.refresh!({
          force: false,
        }) as RpcRefreshOutput

        expect(recovered.failures).toEqual([])
        expect(await setup.models()).toEqual(["recovered"])

        const status = await setup.rpcHandlers.status!({
          providerID: "local",
        }) as RpcStatusOutput

        expect(status.providers[0]?.error).toBeUndefined()
        expect(setup.storageStore.get(setup.key))
          .toMatchObject({
            rawModels: [{ id: "recovered" }],
          })
        expect(setup.fetcher).toHaveBeenCalledTimes(2)
      } finally {
        stop()
        setup.fetcher.mockRestore()
      }
    })

    it.each([401, 403])(
      "preserves authentication failure HTTP %i with stale cache",
      async (statusCode) => {
        const setup = setupStartup(60)
        const stop = await plugin.setup(setup.ctx as never)

        try {
          const stale = expireStartupCache(setup)

          setup.fetcher.mockResolvedValueOnce(
            new Response(null, { status: statusCode }),
          )

          const result = await setup.rpcHandlers.refresh!({
            force: false,
          }) as RpcRefreshOutput

          expect(result.failures).toHaveLength(1)
          expect(result.failures?.[0]).toMatchObject({
            providerID: "local",
            status: statusCode,
            isAuthError: true,
          })
          expect(setup.storageStore.get(setup.key)).toBe(stale)
        } finally {
          stop()
          setup.fetcher.mockRestore()
        }
      },
    )

    it.each([401, 403])(
      "keeps published models and never serves stale cache on authentication failure HTTP %i",
      async (statusCode) => {
        const setup = setupStartup(60)
        const stop = await plugin.setup(setup.ctx as never)

        try {
          const stale = expireStartupCache(setup)
          setup.storageStore.set(setup.key, {
            ...stale,
            rawModels: [{ id: "stale-other" }],
          })

          setup.fetcher.mockResolvedValueOnce(
            new Response(null, { status: statusCode }),
          )

          const result = await setup.rpcHandlers.refresh!({
            force: false,
          }) as RpcRefreshOutput

          expect(result.failures).toHaveLength(1)
          expect(result.failures?.[0]).toMatchObject({
            providerID: "local",
            status: statusCode,
            isAuthError: true,
          })
          expect(await setup.models()).toEqual(["cached"])
          expect(await setup.models()).not.toContain("stale-other")
        } finally {
          stop()
          setup.fetcher.mockRestore()
        }
      },
    )

    it("does not serve stale cache when a forced refresh fails with HTTP 500", async () => {
      const setup = setupStartup(60)
      const stop = await plugin.setup(setup.ctx as never)

      try {
        const entry = expireStartupCache(setup)
        setup.storageStore.set(setup.key, {
          ...entry,
          rawModels: [{ id: "stale-only" }],
        })

        setup.fetcher.mockResolvedValueOnce(
          new Response(null, { status: 500 }),
        )

        const result = await setup.rpcHandlers.refresh!({
          force: true,
        }) as RpcRefreshOutput

        expect(result.failures?.[0]?.status).toBe(500)
        expect(await setup.models()).toEqual(["cached"])
        expect(await setup.models()).not.toContain("stale-only")
      } finally {
        stop()
        setup.fetcher.mockRestore()
      }
    })

    it("uses fresh cache before the one-hour boundary without fetching", async () => {
      const setup = setupStartup(3599)
      const stop = await plugin.setup(setup.ctx as never)
      try {
        expect(await setup.models()).toEqual(["cached"])
        expect(setup.fetcher).not.toHaveBeenCalled()
      } finally {
        stop()
        setup.fetcher.mockRestore()
      }
    })

    it("publishes stale cache at the one-hour boundary, then replaces it after the same fetch completes", async () => {
      const setup = setupStartup(3600)
      const stop = await plugin.setup(setup.ctx as never)
      try {
        expect(await setup.models()).toEqual(["cached"])
        expect(setup.storageStore.get(setup.key)).toBe(setup.entry)
        setup.finish()
        await vi.waitFor(async () => expect(await setup.models()).toEqual(["live"]))
        expect(setup.fetcher).toHaveBeenCalledTimes(1)
        expect(setup.storageStore.get(setup.key)).toMatchObject({ rawModels: [{ id: "live" }] })
      } finally {
        stop()
        setup.fetcher.mockRestore()
      }
    })

    it.each([undefined, 86400])("waits only for timeoutMs when cache age is %s", async (age) => {
      vi.useFakeTimers()
      const setup = setupStartup(age)
      const startup = plugin.setup(setup.ctx as never)
      try {
        await vi.advanceTimersByTimeAsync(999)
        expect(setup.ctx.provider.reload).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(await setup.models()).toEqual([])
        expect(setup.fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
        setup.finish()
        await vi.advanceTimersByTimeAsync(0)
        expect(await setup.models()).toEqual(["live"])
        expect(setup.fetcher).toHaveBeenCalledTimes(1)
      } finally {
        await vi.advanceTimersByTimeAsync(2000)
        const stop = await startup
        stop()
        setup.fetcher.mockRestore()
        vi.useRealTimers()
      }
    })

    it.each(["clear", "hard deadline"])("does not publish or persist a response after %s", async (action) => {
      vi.useFakeTimers()
      const setup = setupStartup()
      const startup = plugin.setup(setup.ctx as never)
      try {
        await vi.advanceTimersByTimeAsync(1000)
        if (action === "clear") await setup.rpcHandlers.cacheClear!({ providerID: "local" })
        else await vi.advanceTimersByTimeAsync(1000)
        expect(setup.fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
        setup.finish()
        await vi.advanceTimersByTimeAsync(0)
        expect(await setup.models()).toEqual([])
        expect(setup.storageStore.has(setup.key)).toBe(false)
      } finally {
        await vi.advanceTimersByTimeAsync(2000)
        const stop = await startup
        stop()
        setup.fetcher.mockRestore()
        vi.useRealTimers()
      }
    })

    it("does not let a delayed startup result replace a forced refresh", async () => {
      const setup = setupStartup(3600)
      const stop = await plugin.setup(setup.ctx as never)
      try {
        setup.fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "forced" }] }) } as Response)
        await setup.rpcHandlers.refresh!({ force: true })
        expect(setup.fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
        setup.finish()
        expect(await setup.models()).toEqual(["forced"])
        expect(setup.storageStore.get(setup.key)).toMatchObject({ rawModels: [{ id: "forced" }] })
      } finally {
        stop()
        setup.fetcher.mockRestore()
      }
    })
  })

  describe("parallel startup", () => {
    it("merges consecutive late results without replacing another provider's models", async () => {
      vi.useFakeTimers()
      const { ctx, rpcHandlers, storageStore } = createTestSetup(["a", "b"].map((id) => ({
        id,
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `https://${id}.example/v1`, modelsDiscovery: { enabled: true, timeoutMs: 1000 } },
      })))
      const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        const id = new URL(String(url)).hostname[0]
        await new Promise((resolve) => setTimeout(resolve, id === "a" ? 1200 : 1400))
        return { ok: true, json: async () => ({ data: [{ id: `${id}-model` }] }) } as Response
      })
      const startup = plugin.setup(ctx as never)
      const models = async () => {
        const status = await rpcHandlers.status!({ details: true }) as RpcStatusOutput
        return status.providers.flatMap((provider) => provider.models?.map((model) => model.id) ?? [])
      }
      try {
        await vi.advanceTimersByTimeAsync(1000)
        expect(await models()).toEqual([])
        expect(fetcher).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(200)
        expect(await models()).toEqual(["a-model"])
        await vi.advanceTimersByTimeAsync(200)
        expect(await models()).toEqual(["a-model", "b-model"])
        expect(storageStore.size).toBe(0)
      } finally {
        await vi.advanceTimersByTimeAsync(2000)
        const stop = await startup
        stop()
        fetcher.mockRestore()
        vi.useRealTimers()
      }
    })
  })

  describe("cacheInspect", () => {
    it("reports fresh cache with model count and TTL", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: "m1" }, { id: "m2" }] }),
      } as Response)

      const { ctx, storageStore, rpcHandlers } = createTestSetup()

      const cacheKeyA = discoveryCacheKey("opencode.models-discovery.v2", "provider-a")
      storageStore.set(cacheKeyA, {
        version: 1,
        fetchedAt: new Date().toISOString(),
        identity: { providerID: "provider-a" },
        rawModels: [{ id: "m1" }, { id: "m2" }],
        enrichments: {},
      })

      try {
        await plugin.setup(ctx as never)
        const inspect = rpcHandlers.cacheInspect as (input?: unknown) => Promise<RpcCacheInspectOutput>
        const result = await inspect()

        expect(result.entries).toHaveLength(2)
        const entryA = result.entries.find((e) => e.providerID === "provider-a")
        expect(entryA).toMatchObject({
          providerID: "provider-a",
          status: "fresh",
          modelCount: 2,
          ttlSeconds: 3600,
        })

        const entryB = result.entries.find((e) => e.providerID === "provider-b")
        expect(entryB).toMatchObject({
          providerID: "provider-b",
          status: "empty",
        })
      } finally {
        fetcher.mockRestore()
      }
    })

    it("reports expired cache when fetchedAt is beyond TTL", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ data: [] }),
      } as Response)

      const { ctx, storageStore, rpcHandlers } = createTestSetup()

      try {
        await plugin.setup(ctx as never)

        const cacheKeyA = discoveryCacheKey("opencode.models-discovery.v2", "provider-a")
        const expiredDate = new Date(Date.now() - 7200 * 1000).toISOString()
        storageStore.set(cacheKeyA, {
          version: 1,
          fetchedAt: expiredDate,
          identity: { providerID: "provider-a" },
          rawModels: [{ id: "old-model" }],
          enrichments: {},
        })

        const inspect = rpcHandlers.cacheInspect as (input?: unknown) => Promise<RpcCacheInspectOutput>
        const result = await inspect({ providerID: "provider-a" })

        expect(result.entries).toHaveLength(1)
        expect(result.entries[0]).toMatchObject({
          providerID: "provider-a",
          status: "stale",
          modelCount: 1,
        })
      } finally {
        fetcher.mockRestore()
      }
    })

    it("reports corrupt cache when entry structure is invalid", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ data: [] }),
      } as Response)

      const { ctx, storageStore, rpcHandlers } = createTestSetup()

      try {
        await plugin.setup(ctx as never)

        const cacheKeyA = discoveryCacheKey("opencode.models-discovery.v2", "provider-a")
        storageStore.set(cacheKeyA, { invalid: "corrupt_data" })

        const inspect = rpcHandlers.cacheInspect as (input?: unknown) => Promise<RpcCacheInspectOutput>
        const result = await inspect({ providerID: "provider-a" })

        expect(result.entries).toHaveLength(1)
        expect(result.entries[0]).toMatchObject({
          providerID: "provider-a",
          status: "corrupt",
        })
      } finally {
        fetcher.mockRestore()
      }
    })

    it("redacts sensitive fields from raw cache inspection", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ data: [] }),
      } as Response)
      const { ctx, storageStore, rpcHandlers } = createTestSetup()
      const cacheKeyA = discoveryCacheKey("opencode.models-discovery.v2", "provider-a")
      storageStore.set(cacheKeyA, {
        version: 1,
        fetchedAt: new Date().toISOString(),
        identity: { providerID: "provider-a", baseURL: "http://127.0.0.1:1234/v1", endpoint: "/v1/models" },
        rawModels: [{ id: "m1", apiKey: "example-raw-secret", nested: { authorization: "Bearer example-raw-secret" } }],
        enrichments: { m1: { token: "example-raw-secret" } },
      })

      try {
        await plugin.setup(ctx as never)
        const status = rpcHandlers.status as (input?: unknown) => Promise<RpcStatusOutput>
        const result = await status({ providerID: "provider-a", rawCache: true })
        const serialized = JSON.stringify(result)
        expect(serialized).not.toContain("example-raw-secret")
        expect(serialized).not.toContain("apiKey")
        expect(serialized).not.toContain("authorization")
      } finally {
        fetcher.mockRestore()
      }
    })
  })

  describe("cacheClear", () => {
    it("clears single provider cache and preserves user overrides and other providers", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ data: [] }),
      } as Response)

      const { ctx, storageStore, rpcHandlers } = createTestSetup()
      const cacheKeyA = discoveryCacheKey("opencode.models-discovery.v2", "provider-a")
      const cacheKeyB = discoveryCacheKey("opencode.models-discovery.v2", "provider-b")
      const overrideKey = "discovery-override:provider-a:model-1"

      storageStore.set(cacheKeyA, { version: 1, rawModels: [] })
      storageStore.set(cacheKeyB, { version: 1, rawModels: [] })
      storageStore.set(overrideKey, { name: "Custom Name", enabled: true })

      try {
        await plugin.setup(ctx as never)
        const clear = rpcHandlers.cacheClear as (input?: unknown) => Promise<RpcCacheClearOutput>
        const result = await clear({ providerID: "provider-a" })

        expect(result.cleared).toBe(1)
        expect(storageStore.has(cacheKeyA)).toBe(false)
        expect(storageStore.has(cacheKeyB)).toBe(true)
        expect(storageStore.has(overrideKey)).toBe(true)
      } finally {
        fetcher.mockRestore()
      }
    })

    it("clears all provider caches while preserving user overrides", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ data: [] }),
      } as Response)

      const { ctx, storageStore, rpcHandlers } = createTestSetup()
      const cacheKeyA = discoveryCacheKey("opencode.models-discovery.v2", "provider-a")
      const cacheKeyB = discoveryCacheKey("opencode.models-discovery.v2", "provider-b")
      const overrideKey = "discovery-override:provider-a:model-1"

      storageStore.set(cacheKeyA, { version: 1, rawModels: [] })
      storageStore.set(cacheKeyB, { version: 1, rawModels: [] })
      storageStore.set(overrideKey, { name: "Custom Name", enabled: true })

      try {
        await plugin.setup(ctx as never)
        const clear = rpcHandlers.cacheClear as (input?: unknown) => Promise<RpcCacheClearOutput>
        const result = await clear()

        expect(result.cleared).toBe(2)
        expect(storageStore.has(cacheKeyA)).toBe(false)
        expect(storageStore.has(cacheKeyB)).toBe(false)
        expect(storageStore.has(overrideKey)).toBe(true)
      } finally {
        fetcher.mockRestore()
      }
    })
  })

  describe("model overrides", () => {
    it("persists, lists, applies, and deletes a model override", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: "model-1" }] }),
      } as Response)
      const { ctx, storageStore, rpcHandlers } = createTestSetup([
        {
          id: "provider-a",
          name: "Provider A",
          package: "@opencode/ai/providers/openai-compatible",
          settings: {
            baseURL: "http://127.0.0.1:1234/v1",
            modelsDiscovery: { enabled: true },
          },
        },
      ])

      try {
        await plugin.setup(ctx as never)
        const set = rpcHandlers.overrideSet as (input: unknown) => Promise<{ success: boolean }>
        const list = rpcHandlers.overrideList as (input?: unknown) => Promise<RpcOverrideListOutput>
        const status = rpcHandlers.status as (input?: unknown) => Promise<RpcStatusOutput>
        const remove = rpcHandlers.overrideDelete as (input: unknown) => Promise<{ success: boolean }>

        await expect(set({ providerID: "provider-a", modelID: "model-1", patch: { name: "Custom model", limit: { context: 65536 } } })).resolves.toMatchObject({ success: true })
        expect(storageStore.has("overrides:provider-a:model-1")).toBe(true)

        const listed = await list({ providerID: "provider-a" })
        expect(listed.overrides).toHaveLength(1)
        expect(listed.overrides[0]).toMatchObject({ modelID: "model-1", patch: { name: "Custom model" } })

        const report = await status({ providerID: "provider-a", details: true })
        expect(report.providers[0]?.models[0]).toMatchObject({
          name: "Custom model",
          override: expect.objectContaining({ modelID: "model-1" }),
        })
        expect(report.providers[0]?.models[0]?.detail).toContain("Override")

        await expect(remove({ providerID: "provider-a", modelID: "model-1" })).resolves.toEqual({ success: true })
        expect(storageStore.has("overrides:provider-a:model-1")).toBe(false)
      } finally {
        fetcher.mockRestore()
      }
    })

    it("restores an override after a second plugin setup using the same storage", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ data: [{ id: "model-1" }] }),
      } as Response)
      const first = createTestSetup([
        {
          id: "provider-a",
          name: "Provider A",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:1234/v1", modelsDiscovery: { enabled: true, cache: { enabled: true } } },
        },
      ])

      try {
        const cleanup = await plugin.setup(first.ctx as never)
        const set = first.rpcHandlers.overrideSet as (input: unknown) => Promise<unknown>
        await set({ providerID: "provider-a", modelID: "model-1", patch: { name: "Restored name" } })
        cleanup?.()

        const second = createTestSetup([
          {
            id: "provider-a",
            name: "Provider A",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://127.0.0.1:1234/v1", modelsDiscovery: { enabled: true, cache: { enabled: true } } },
          },
        ])
        // Reuse the durable storage from the first setup to model a service restart.
        second.ctx.storage.get.mockImplementation(async (key: string) => first.storageStore.get(key))
        second.ctx.storage.set.mockImplementation(async (key: string, value: unknown) => { first.storageStore.set(key, value) })
        second.ctx.storage.remove.mockImplementation(async (key: string) => { first.storageStore.delete(key) })
        second.ctx.storage.scan.mockImplementation(async ({ prefix }: { prefix: string }) => ({
          entries: [...first.storageStore.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
        }))
        await plugin.setup(second.ctx as never)
        const status = second.rpcHandlers.status as (input?: unknown) => Promise<RpcStatusOutput>
        const result = await status({ providerID: "provider-a", details: true })
        expect(result.providers[0]?.models[0]?.name).toBe("Restored name")
      } finally {
        fetcher.mockRestore()
      }
    })

    it("reapplies an override when a temporarily missing model returns", async () => {
      const fetcher = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "model-1" }] }) } as Response)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) } as Response)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "model-1" }] }) } as Response)
      const { ctx, rpcHandlers } = createTestSetup([
        {
          id: "provider-a",
          name: "Provider A",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:1234/v1", modelsDiscovery: { enabled: true } },
        },
      ])

      try {
        await plugin.setup(ctx as never)
        const set = rpcHandlers.overrideSet as (input: unknown) => Promise<unknown>
        const refresh = rpcHandlers.refresh as (input?: unknown) => Promise<unknown>
        const status = rpcHandlers.status as (input?: unknown) => Promise<RpcStatusOutput>
        await set({ providerID: "provider-a", modelID: "model-1", patch: { name: "Persistent name" } })
        expect((await status({ providerID: "provider-a", details: true })).providers[0]?.models).toEqual([])
        await refresh({ force: true })
        expect((await status({ providerID: "provider-a", details: true })).providers[0]?.models[0]?.name).toBe("Persistent name")
      } finally {
        fetcher.mockRestore()
      }
    })
  })
})

describe("V2 Status RPC", () => {
  it("returns the resolved status report without exposing credentials", async () => {
    const rpcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    const ctx = {
      app: { version: "2.0.14" },
      options: {},
      provider: {
        transform: vi.fn(),
        reload: vi.fn().mockResolvedValue(undefined),
        list: vi.fn().mockResolvedValue({ data: [{
          id: "provider-a",
          name: "Provider A",
          package: "@opencode/ai/providers/openai-compatible",
          settings: {
            baseURL: "http://127.0.0.1:1234/v1",
            modelsDiscovery: { enabled: true },
          },
        }] }),
      },
      integration: {
        transform: vi.fn(),
        reload: vi.fn().mockResolvedValue(undefined),
        connection: { active: vi.fn().mockResolvedValue(undefined), resolve: vi.fn() },
      },
      event: {
        subscribe: vi.fn().mockReturnValue({
          async *[Symbol.asyncIterator]() {},
        }),
      },
      tool: { transform: vi.fn() },
      rpc: {
        register: vi.fn().mockImplementation(async (def, handlers) => {
          if (def === DiscoveryRpcDefinition) Object.assign(rpcHandlers, handlers)
        }),
      },
    }

    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "model-a" }] }),
    } as Response)

    try {
      await plugin.setup(ctx as never)
      const status = rpcHandlers.status as (input?: unknown) => Promise<RpcStatusOutput>
      const result = await status({ details: true })

      expect(result.report).toContain("Provider: `provider-a` (Provider A)")
      expect(result.report).toContain("model-a")
      expect(result.providers).toEqual([{
        id: "provider-a",
        name: "Provider A",
        modelCount: 1,
        models: [expect.objectContaining({ id: "model-a", name: expect.any(String), detail: expect.stringContaining("API Model ID:") })],
      }])
      expect((await status({ providerID: "missing" })).providers).toEqual([])
      expect(result.report).not.toContain("apiKey")
      expect(result.report).not.toContain("Authorization")
    } finally {
      fetcher.mockRestore()
    }
  })
})
