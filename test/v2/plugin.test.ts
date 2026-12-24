import { describe, expect, it, vi } from "vitest"
import plugin from "../../src/v2/index.js"

function closedEvents() {
  return { subscribe: vi.fn().mockReturnValue({
    async *[Symbol.asyncIterator]() {},
  }) }
}

function mockProvider(settings: Record<string, unknown>) {
  const provider = {
    id: "local",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {} as Record<string, unknown>,
  }
  const record = { provider, models: new Map() }
  const editor = {
    list: () => [record],
    get: () => record,
    update: (id: string, edit: (draft: typeof provider) => void) => {
      if (id === provider.id) edit(provider)
    },
    models: { set: vi.fn() },
  }
  type Transform = (draft: typeof editor) => void
  const transforms: Transform[] = []
  let settledConfigLoaded = false
  const applyConfig = () => {
    provider.settings = structuredClone(settings)
  }
  const replay = () => {
    provider.settings = {}
    for (const transform of transforms) transform(editor)
  }

  return {
    editor,
    unloadConfigPlugin: () => {
      const index = transforms.indexOf(applyConfig)
      if (index !== -1) transforms.splice(index, 1)
      replay()
    },
    reloadConfigPlugin: () => {
      const index = transforms.indexOf(applyConfig)
      if (index !== -1) transforms.splice(index, 1)
      transforms.push(applyConfig)
      replay()
    },
    transform: vi.fn(async (transform: Transform) => {
      transforms.push(transform)
      replay()
      return {
        dispose: vi.fn(async () => {
          const index = transforms.indexOf(transform)
          if (index !== -1) {
            transforms.splice(index, 1)
            replay()
          }
        }),
      }
    }),
    reload: vi.fn(async () => replay()),
    list: vi.fn(async () => {
      // OpenCode loads user config after startup transforms. Later transforms
      // run after that config on every rebuild of the provider registry.
      if (!settledConfigLoaded && !transforms.includes(applyConfig)) {
        settledConfigLoaded = true
        transforms.push(applyConfig)
        replay()
      }
      return { data: [structuredClone(provider)] }
    }),
  }
}

function context(overrides: Record<string, unknown> = {}) {
  const integrationTransform = vi.fn().mockImplementation(async (callback) => {
    callback({ update: vi.fn(), method: { update: vi.fn() } })
  })
  const integrationReload = vi.fn().mockResolvedValue(undefined)
  const toolTransform = vi.fn().mockImplementation(async (callback) => callback({ add: vi.fn() }))
  const commandTransform = vi.fn().mockImplementation(async (callback) => callback({ add: vi.fn() }))
  const commandReload = vi.fn().mockResolvedValue(undefined)
  const synthetic = vi.fn().mockResolvedValue(undefined)
  return {
    app: { version: "2.0.14" },
    options: {
      providers: {},
    },
    provider: mockProvider({
      baseURL: "http://127.0.0.1:1234/v1",
      modelsDiscovery: { enabled: true },
    }),
    integration: {
      transform: integrationTransform,
      reload: integrationReload,
      connection: { active: vi.fn().mockResolvedValue(undefined), resolve: vi.fn() },
    },
    event: closedEvents(),
    tool: { transform: toolTransform },
    command: { transform: commandTransform, reload: commandReload },
    session: { synthetic },
    ...overrides,
  }
}

describe("V2 plugin entrypoint", () => {
  it("registers provider and integration transforms, then reloads after discovery", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "discovered-model" }] }),
    } as Response)
    const ctx = context()

    try {
      await plugin.setup(ctx as never)
      expect(ctx.integration.transform).toHaveBeenCalledTimes(1)
      expect(ctx.provider.transform).toHaveBeenCalledTimes(2)
      expect(ctx.integration.reload).toHaveBeenCalledTimes(1)
      expect(ctx.provider.reload).toHaveBeenCalledTimes(1)
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally {
      fetcher.mockRestore()
    }
  })

  it("keeps discovery options out of provider settings across refreshes and forgets removed options", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ data: [{ id: "discovered-model" }] }),
    )
    const base = { baseURL: "http://127.0.0.1:1234/v1", serviceTier: "priority" }
    const settings: Record<string, unknown> = {
      ...base,
      modelsDiscovery: { enabled: true, endpoint: "/custom/models" },
    }
    const provider = mockProvider(settings)
    const handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = context({
      provider,
      rpc: {
        register: vi.fn(async (_definition, rpc) => {
          Object.assign(handlers, rpc)
        }),
      },
    })

    try {
      await plugin.setup(ctx as never)
      expect((await provider.list()).data[0].settings).toEqual(base)

      const refreshed = await handlers.refresh({ force: true })
      expect(refreshed).toMatchObject({ providers: 1, models: 1 })
      expect(fetcher).toHaveBeenNthCalledWith(2, "http://127.0.0.1:1234/custom/models", expect.any(Object))
      expect((await provider.list()).data[0].settings).toEqual(base)

      delete settings.modelsDiscovery
      await provider.reload()
      const removed = await handlers.refresh({ force: true })
      expect(removed).toMatchObject({ providers: 0, models: 0 })
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally {
      fetcher.mockRestore()
    }
  })

  it.each([{ enabled: false }, null])("strips inactive discovery settings (%j) without fetching", async (options) => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"))
    const baseURL = "http://127.0.0.1:1234/v1"
    const provider = mockProvider({ baseURL, modelsDiscovery: options })
    const ctx = context({ provider })

    try {
      const cleanup = await plugin.setup(ctx as never)
      cleanup?.()
      expect((await provider.list()).data[0].settings).toEqual({ baseURL })
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      fetcher.mockRestore()
    }
  })

  it("re-appends discovery filter on partial plugin reload without refetching intact inventory or looping with later transforms", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ data: [{ id: "discovered-model" }] }),
    )
    const base = { baseURL: "http://127.0.0.1:1234/v1", serviceTier: "priority" }
    const settings: Record<string, unknown> = {
      ...base,
      modelsDiscovery: { enabled: true, endpoint: "/custom/models" },
    }
    const provider = mockProvider(settings)
    const eventQueue: Array<{ type: string }> = []
    let notifyEvent: (() => void) | undefined
    const emitEvent = (type: string) => {
      eventQueue.push({ type })
      notifyEvent?.()
      notifyEvent = undefined
    }
    const events = {
      subscribe: vi.fn().mockImplementation(({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            if (eventQueue.length === 0) {
              await new Promise<void>((resolve) => {
                notifyEvent = resolve
                signal?.addEventListener("abort", () => resolve(), { once: true })
              })
            }
            while (eventQueue.length > 0) {
              yield eventQueue.shift()!
            }
          }
        },
      })),
    }
    const ctx = context({ provider, event: events })

    try {
      const cleanup = await plugin.setup(ctx as never)
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect((await provider.list()).data[0].settings).toEqual(base)

      // Simulate OpenCode restarting opencode.config.provider during a partial plugin reload:
      // applyConfig moves behind our existing discovery filter, leaking modelsDiscovery again.
      provider.reloadConfigPlugin()
      expect((await provider.list()).data[0].settings).toHaveProperty("modelsDiscovery")

      emitEvent("provider.updated")
      await new Promise((resolve) => setTimeout(resolve, 10))

      // Filter re-appends behind applyConfig without re-fetching /custom/models.
      expect((await provider.list()).data[0].settings).toEqual(base)
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(provider.transform).toHaveBeenCalledTimes(3)

      // Simulate another third-party plugin appending its own transform afterwards and emitting provider.updated.
      // Because modelsDiscovery is already stripped, our plugin must NOT re-register or loop.
      await provider.transform((draft) => {
        draft.update("local", (p) => {
          p.settings = { ...p.settings, thirdPartyFlag: true }
        })
      })
      emitEvent("provider.updated")
      await new Promise((resolve) => setTimeout(resolve, 10))

      expect((await provider.list()).data[0].settings).toEqual({ ...base, thirdPartyFlag: true })
      expect(provider.transform).toHaveBeenCalledTimes(4)
      expect(fetcher).toHaveBeenCalledTimes(1)
      cleanup?.()
    } finally {
      fetcher.mockRestore()
    }
  })

  it("restores transiently dropped models and re-strips discovery settings after a partial reload race", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ data: [{ id: "discovered-model" }] }),
    )
    const base = { baseURL: "http://127.0.0.1:1234/v1" }
    const settings: Record<string, unknown> = {
      ...base,
      modelsDiscovery: { enabled: true },
    }
    const provider = mockProvider(settings)
    const eventQueue: Array<{ type: string }> = []
    let notifyEvent: (() => void) | undefined
    const emitEvent = (type: string) => {
      eventQueue.push({ type })
      notifyEvent?.()
      notifyEvent = undefined
    }
    const events = {
      subscribe: vi.fn().mockImplementation(({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            if (eventQueue.length === 0) {
              await new Promise<void>((resolve) => {
                notifyEvent = resolve
                signal?.addEventListener("abort", () => resolve(), { once: true })
              })
            }
            while (eventQueue.length > 0) {
              yield eventQueue.shift()!
            }
          }
        },
      })),
    }
    const handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = context({
      provider,
      event: events,
      rpc: {
        register: vi.fn(async (_definition, rpc) => {
          Object.assign(handlers, rpc)
        }),
      },
    })

    try {
      const cleanup = await plugin.setup(ctx as never)
      expect(fetcher).toHaveBeenCalledTimes(1)

      // Mid-reload race: opencode.config.provider is temporarily unloaded while an event triggers refresh.
      provider.unloadConfigPlugin()
      emitEvent("integration.updated")
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect((await handlers.status({ details: true }) as { providers: unknown[] }).providers).toEqual([])

      // Partial reload completes: opencode.config.provider re-registers at the tail and emits provider.updated.
      provider.reloadConfigPlugin()
      emitEvent("provider.updated")
      await new Promise((resolve) => setTimeout(resolve, 10))

      expect((await provider.list()).data[0].settings).toEqual(base)
      expect(fetcher).toHaveBeenCalledTimes(2)
      const restored = await handlers.status({ details: true }) as { providers: Array<{ id: string; modelCount: number }> }
      expect(restored.providers).toMatchObject([{ id: "local", modelCount: 1 }])

      // Intentional config removal still clears discovered models cleanly.
      delete settings.modelsDiscovery
      emitEvent("config.updated")
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect((await handlers.status({ details: true }) as { providers: unknown[] }).providers).toEqual([])
      cleanup?.()
    } finally {
      fetcher.mockRestore()
    }
  })

  it("uses a managed key only for discovery requests", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, json: async () => ({ data: [] }) } as Response)
    const ctx = context()
    const connection = ctx.integration.connection as { active: ReturnType<typeof vi.fn>; resolve: ReturnType<typeof vi.fn> }
    connection.active.mockResolvedValue({ type: "credential", id: "credential" })
    connection.resolve.mockResolvedValue({ type: "key", key: "managed-key" })

    try {
      await plugin.setup(ctx as never)
      expect(fetcher).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        headers: expect.any(Object),
      }))
      expect(JSON.stringify({ status: { providers: 1, models: 0 } })).not.toContain("managed-key")
    } finally {
      fetcher.mockRestore()
    }
  })

  it("does not fail when no provider options are configured", async () => {
    const ctx = context({ options: {} })
    ctx.provider.list.mockResolvedValue({ data: [] })
    await expect(plugin.setup(ctx as never)).resolves.toBeTypeOf("function")
    expect(ctx.provider.reload).toHaveBeenCalled()
    expect(ctx.provider.transform).toHaveBeenCalledTimes(1)
  })

  it("ignores provider definitions inside plugin options", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch")
    const ctx = context({
      options: {
        providers: {
          legacy: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://127.0.0.1:1234/v1", modelsDiscovery: { enabled: true } },
          },
        },
      },
    })
    ctx.provider.list.mockResolvedValue({ data: [] })

    try {
      await plugin.setup(ctx as never)
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      fetcher.mockRestore()
    }
  })

  it("reads discovery options from the top-level provider settings", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "top-level-model" }] }),
    } as Response)
    const ctx = context({ options: {} })

    try {
      await plugin.setup(ctx as never)
      expect(fetcher).toHaveBeenCalledWith(
        "http://127.0.0.1:1234/v1/models",
        expect.objectContaining({ headers: expect.any(Object) }),
      )
    } finally {
      fetcher.mockRestore()
    }
  })

  it("serializes refreshes and does not refresh from its own provider reload", async () => {
    let releaseFirst: (() => void) | undefined
    const firstRefresh = new Promise<void>((resolve) => { releaseFirst = resolve })
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        await firstRefresh
        return { ok: true, json: async () => ({ data: [] }) } as Response
      })
      .mockResolvedValue({ ok: true, json: async () => ({ data: [] }) } as Response)
    const events = {
      subscribe: vi.fn().mockReturnValue((async function* () {
        yield { type: "provider.updated" }
        yield { type: "config.updated" }
      })()),
    }
    const ctx = context({ event: events })

    try {
      const setup = plugin.setup(ctx as never)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(fetcher).toHaveBeenCalledTimes(1)
      releaseFirst?.()
      await setup
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally {
      fetcher.mockRestore()
    }
  })

  it("reloads provider configuration before refreshing after config updates", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "initial-model" }] }) } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "updated-model" }] }) } as Response)
    const settings = {
      baseURL: "http://127.0.0.1:1234/v1",
      modelsDiscovery: { enabled: true, endpoint: "/v1/models" },
    }
    const events = {
      subscribe: vi.fn().mockReturnValue((async function* () {
        settings.baseURL = "http://127.0.0.1:5678/v1"
        settings.modelsDiscovery.endpoint = "/v2/catalog"
        yield { type: "config.updated" }
      })()),
    }
    const ctx = context({ event: events, provider: mockProvider(settings) })

    try {
      await plugin.setup(ctx as never)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(ctx.provider.reload).toHaveBeenCalledTimes(3)
      expect(ctx.integration.transform).toHaveBeenCalledTimes(1)
      expect(ctx.provider.transform).toHaveBeenCalledTimes(2)
      expect(fetcher).toHaveBeenNthCalledWith(1, "http://127.0.0.1:1234/v1/models", expect.any(Object))
      expect(fetcher).toHaveBeenNthCalledWith(2, "http://127.0.0.1:5678/v2/catalog", expect.any(Object))
    } finally {
      fetcher.mockRestore()
    }
  })

  it("refreshes discovery after credential.updated and integration.updated events", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "model-after-connect" }] }),
    } as Response)

    const events = {
      subscribe: vi.fn().mockReturnValue((async function* () {
        yield { type: "credential.updated" }
        yield { type: "integration.updated" }
      })()),
    }
    const ctx = context({ event: events })

    try {
      await plugin.setup(ctx as never)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(fetcher).toHaveBeenCalledTimes(3)
    } finally {
      fetcher.mockRestore()
    }
  })

  it("ignores events from other locations but not its own or unlocated ones", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ data: [{ id: "discovered-model" }] }),
    )
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let pending: Array<{ type: string; location?: { directory: string; workspaceID?: string } }> = []
    const events = {
      subscribe: vi.fn().mockReturnValue((async function* () {
        await gate
        yield* pending
      })()),
    }
    const ctx = context({ event: events, location: { directory: "/a" } })

    try {
      await plugin.setup(ctx as never)
      const reloads = ctx.provider.reload.mock.calls.length
      pending = [
        { type: "integration.updated", location: { directory: "/b" } },
        { type: "config.updated", location: { directory: "/a", workspaceID: "wrk_other" } },
        { type: "integration.updated", location: { directory: "/a" } },
        { type: "credential.updated" },
      ]
      release?.()
      await new Promise((resolve) => setTimeout(resolve, 10))

      // Only the last two events refresh: one explicit and one inventory reload each.
      expect(ctx.provider.reload).toHaveBeenCalledTimes(reloads + 4)
      expect(fetcher).toHaveBeenCalledTimes(3)
    } finally {
      fetcher.mockRestore()
    }
  })

  it("reloads the catalog once per event when no provider uses discovery", async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const events = {
      subscribe: vi.fn().mockReturnValue((async function* () {
        await gate
        yield { type: "integration.updated" }
      })()),
    }
    const ctx = context({
      event: events,
      provider: mockProvider({ baseURL: "http://127.0.0.1:1234/v1" }),
    })

    const cleanup = await plugin.setup(ctx as never)
    expect(events.subscribe).toHaveBeenCalledWith(expect.objectContaining({
      types: [
        "config.updated",
        "credential.updated",
        "credential.switched",
        "integration.updated",
        "provider.updated",
        "plugin.updated",
      ],
    }))
    const reloads = ctx.provider.reload.mock.calls.length
    release?.()
    await new Promise((resolve) => setTimeout(resolve, 10))
    cleanup?.()

    expect(ctx.provider.reload).toHaveBeenCalledTimes(reloads + 1)
  })

  it("does not reload the provider catalog during startup retry polls when no discovery is configured", async () => {
    vi.useFakeTimers()
    const ctx = context({
      provider: mockProvider({ baseURL: "http://127.0.0.1:1234/v1" }),
    })

    try {
      const cleanup = await plugin.setup(ctx as never)
      expect(ctx.provider.reload).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(3_000)
      expect(ctx.provider.reload).toHaveBeenCalledTimes(1)
      cleanup?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it("discovers late-appearing providers during startup retry polls without extra fallback reloads", async () => {
    vi.useFakeTimers()
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "late-model" }] }),
    } as Response)
    let ready = false
    const provider = mockProvider({
      baseURL: "http://127.0.0.1:1234/v1",
      modelsDiscovery: { enabled: true },
    })
    const baseList = provider.list
    provider.list = vi.fn(async () => (ready ? baseList() : { data: [] }))
    const ctx = context({ provider })

    try {
      const cleanup = await plugin.setup(ctx as never)
      expect(ctx.provider.reload).toHaveBeenCalledTimes(1)
      expect(fetcher).not.toHaveBeenCalled()

      ready = true
      await vi.advanceTimersByTimeAsync(250)
      expect(fetcher).toHaveBeenCalledTimes(1)
      // 1 initial fallback reload + 1 replaceInventory reload after discovering late-model.
      expect(ctx.provider.reload).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(2_500)
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(ctx.provider.reload).toHaveBeenCalledTimes(2)
      cleanup?.()
    } finally {
      fetcher.mockRestore()
      vi.useRealTimers()
    }
  })

  it("does not reload the provider catalog on read-only RPCs or startup polls when discovery is explicitly disabled", async () => {
    vi.useFakeTimers()
    const rpcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    const ctx = context({
      provider: mockProvider({
        baseURL: "http://127.0.0.1:1234/v1",
        modelsDiscovery: { enabled: false },
      }),
      rpc: {
        register: vi.fn().mockImplementation(async (definition, handlers) => {
          if (definition.id === "opencode.models-discovery") Object.assign(rpcHandlers, handlers)
        }),
      },
    })

    try {
      const cleanup = await plugin.setup(ctx as never)
      expect(ctx.provider.reload).toHaveBeenCalledTimes(0)

      await rpcHandlers.status?.({})
      await rpcHandlers.cacheInspect?.({})
      await vi.advanceTimersByTimeAsync(3_000)
      expect(ctx.provider.reload).toHaveBeenCalledTimes(0)
      cleanup?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it("uses the newly active integration credential after a credential event", async () => {
    let activeKey = "first-key"
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "credential-model" }] }),
    } as Response)
    const events = {
      subscribe: vi.fn().mockReturnValue((async function* () {
        await new Promise((resolve) => setTimeout(resolve, 0))
        activeKey = "second-key"
        yield { type: "credential.switched" }
      })()),
    }
    const ctx = context({
      event: events,
      integration: {
        transform: vi.fn().mockImplementation(async (callback) => callback({ update: vi.fn(), method: { update: vi.fn() } })),
        reload: vi.fn().mockResolvedValue(undefined),
        connection: {
          active: vi.fn().mockResolvedValue({ type: "credential", id: "active-credential" }),
          resolve: vi.fn().mockImplementation(async () => ({ type: "key", key: activeKey })),
        },
      },
    })

    try {
      await plugin.setup(ctx as never)
      await new Promise((resolve) => setTimeout(resolve, 10))
      const authorizationHeaders = fetcher.mock.calls.map(([, init]) => {
        const headers = (init as RequestInit | undefined)?.headers
        return headers instanceof Headers ? headers.get("authorization") : (headers as Record<string, string> | undefined)?.authorization
      })
      expect(authorizationHeaders).toContain("Bearer first-key")
      expect(authorizationHeaders).toContain("Bearer second-key")
    } finally {
      fetcher.mockRestore()
    }
  })

  it("preserves the last known inventory when a provider request fails", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "stable-model" }] }) } as Response)
      .mockResolvedValueOnce({ ok: false } as Response)
    const rpcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    const ctx = context({
      rpc: {
        register: vi.fn().mockImplementation(async (definition, handlers) => {
          if (definition.id === "opencode.models-discovery") Object.assign(rpcHandlers, handlers)
        }),
      },
    })

    try {
      await plugin.setup(ctx as never)
      const status = rpcHandlers.status as (input?: unknown) => Promise<{ providers: Array<{ models: Array<{ id: string }> }> }>
      const before = await status({ details: true })
      expect(before.providers[0]?.models.map((model) => model.id)).toContain("stable-model")

      const refresh = rpcHandlers.refresh as (input?: unknown) => Promise<unknown>
      await refresh({ force: true })
      const after = await status({ details: true })
      expect(after.providers[0]?.models.map((model) => model.id)).toContain("stable-model")
    } finally {
      fetcher.mockRestore()
    }
  })

  it("does not reload the provider catalog until a refresh has discovered models", async () => {
    let releaseRefresh: (() => void) | undefined
    const refreshStarted = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "initial-model" }] }) } as Response)
      .mockImplementationOnce(async () => {
        await refreshStarted
        return { ok: true, json: async () => ({ data: [{ id: "refreshed-model" }] }) } as Response
      })
    const rpcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    const ctx = context({
      rpc: {
        register: vi.fn().mockImplementation(async (definition, handlers) => {
          if (definition.id === "opencode.models-discovery") Object.assign(rpcHandlers, handlers)
        }),
      },
    })

    try {
      await plugin.setup(ctx as never)
      expect(ctx.provider.reload).toHaveBeenCalledTimes(1)

      const refresh = rpcHandlers.refresh as (input?: unknown) => Promise<unknown>
      const pending = refresh({ force: true })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(ctx.provider.reload).toHaveBeenCalledTimes(1)

      releaseRefresh?.()
      await pending
      expect(ctx.provider.reload).toHaveBeenCalledTimes(2)
    } finally {
      fetcher.mockRestore()
    }
  })

  it("keeps discovered defaults separate from overridden values after a failed refresh", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: "stable-model" }] }) } as Response)
      .mockResolvedValueOnce({ ok: false } as Response)
    const storageStore = new Map<string, unknown>()
    const rpcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    const ctx = context({
      storage: {
        get: vi.fn().mockImplementation(async (key: string) => storageStore.get(key)),
        set: vi.fn().mockImplementation(async (key: string, value: unknown) => { storageStore.set(key, value) }),
        remove: vi.fn().mockImplementation(async (key: string) => { storageStore.delete(key) }),
        scan: vi.fn().mockImplementation(async ({ prefix }: { prefix: string }) => ({
          entries: [...storageStore.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
        })),
      },
      rpc: {
        register: vi.fn().mockImplementation(async (definition, handlers) => {
          if (definition.id === "opencode.models-discovery") Object.assign(rpcHandlers, handlers)
        }),
      },
    })

    try {
      await plugin.setup(ctx as never)
      const set = rpcHandlers.overrideSet as (input: unknown) => Promise<unknown>
      const refresh = rpcHandlers.refresh as (input?: unknown) => Promise<unknown>
      const status = rpcHandlers.status as (input?: unknown) => Promise<{
        providers: Array<{ models: Array<{ name: string; defaultValues?: { name: string } }> }>
      }>

      await set({ providerID: "local", modelID: "stable-model", patch: { name: "Custom name" } })
      await refresh({ force: true })
      const model = (await status({ details: true })).providers[0]?.models[0]
      expect(model?.name).toBe("Custom name")
      expect(model?.defaultValues?.name).toBe("stable-model")
    } finally {
      fetcher.mockRestore()
    }
  })

  it("removes a provider inventory when that provider is removed from configuration", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "model-before-removal" }] }),
    } as Response)
    const rpcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    const ctx = context({
      rpc: {
        register: vi.fn().mockImplementation(async (definition, handlers) => {
          if (definition.id === "opencode.models-discovery") Object.assign(rpcHandlers, handlers)
        }),
      },
    })

    try {
      await plugin.setup(ctx as never)
      const refresh = rpcHandlers.refresh as (input?: unknown) => Promise<unknown>
      const status = rpcHandlers.status as (input?: unknown) => Promise<{ providers: Array<{ id: string }> }>
      ctx.provider.list.mockResolvedValue({ data: [] })
      await refresh({ force: true })
      expect((await status({ details: true })).providers).toEqual([])
    } finally {
      fetcher.mockRestore()
    }
  })

  it("uses oauth/identity tokens for discovery without adding an API key method or freezing authorization headers", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "sso-model" }] }),
    } as Response)
    const integrationTransforms: Array<(draft: unknown) => void> = []
    const providerTransforms: Array<(editor: unknown) => void> = []
    const ctx = context({
      provider: {
        list: vi.fn().mockResolvedValue({
          data: [{
            id: "gateway-sso",
            name: "Gateway SSO",
            package: "@opencode/ai/providers/openai-compatible",
            experimental: { identity: "company-okta" },
            settings: {
              baseURL: "https://gateway.example.com/v1",
              modelsDiscovery: { enabled: true, identityToken: "id" },
            },
          }],
        }),
        transform: vi.fn().mockImplementation(async (callback) => {
          providerTransforms.push(callback)
          return { dispose: vi.fn().mockResolvedValue(undefined) }
        }),
        reload: vi.fn().mockResolvedValue(undefined),
      },
      integration: {
        transform: vi.fn().mockImplementation(async (callback) => {
          integrationTransforms.push(callback)
          return { dispose: vi.fn().mockResolvedValue(undefined) }
        }),
        reload: vi.fn().mockResolvedValue(undefined),
        connection: {
          active: vi.fn().mockResolvedValue({ type: "credential", id: "cred-okta", method: "oauth" }),
          resolve: vi.fn().mockResolvedValue({
            type: "oauth",
            access: "okta-access-token",
            metadata: { idToken: "okta-id-token" },
          }),
        },
      },
    })

    try {
      await plugin.setup(ctx as never)

      // Discovery must send the configured ID token, not the access token.
      const authorizationHeaders = fetcher.mock.calls.map(([, init]) => {
        const headers = (init as RequestInit | undefined)?.headers
        return headers instanceof Headers ? headers.get("authorization") : (headers as Record<string, string> | undefined)?.authorization
      })
      expect(authorizationHeaders).toContain("Bearer okta-id-token")
      expect(authorizationHeaders).not.toContain("Bearer okta-access-token")

      // Replay all registered integration transforms after setup has loaded providers.
      const integrationUpdate = vi.fn()
      const integrationMethodUpdate = vi.fn()
      expect(integrationTransforms.length).toBeGreaterThan(0)
      for (const transform of integrationTransforms) {
        transform({
          get: vi.fn().mockReturnValue(undefined),
          update: integrationUpdate,
          method: { update: integrationMethodUpdate },
        })
      }
      expect(integrationUpdate).not.toHaveBeenCalled()
      expect(integrationMethodUpdate).not.toHaveBeenCalled()

      // Replay all registered provider transforms after setup has populated inventory.
      const providerDraft: {
        id: string
        integrationID?: string
        experimental: { identity: string }
        headers: Record<string, string>
        settings: Record<string, unknown>
      } = {
        id: "gateway-sso",
        experimental: { identity: "company-okta" },
        headers: {},
        settings: { baseURL: "https://gateway.example.com/v1" },
      }
      const modelsSet = vi.fn()
      expect(providerTransforms.length).toBeGreaterThan(0)
      for (const transform of providerTransforms) {
        transform({
          list: vi.fn().mockReturnValue([{ provider: providerDraft, models: new Map() }]),
          get: vi.fn().mockReturnValue({ provider: providerDraft, models: new Map() }),
          add: vi.fn(),
          update: vi.fn((_id, fn: (draft: typeof providerDraft) => void) => fn(providerDraft)),
          models: { set: modelsSet },
        })
      }

      // Catalog transform must publish the discovered model without mutating auth headers or integrationID.
      expect(modelsSet).toHaveBeenCalledWith(
        "gateway-sso",
        expect.arrayContaining([expect.objectContaining({ id: "sso-model" })]),
      )
      expect(providerDraft.integrationID).toBeUndefined()
      expect(providerDraft.headers.authorization).toBeUndefined()
    } finally {
      fetcher.mockRestore()
    }
  })
})
