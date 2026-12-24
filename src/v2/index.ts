import { Plugin } from "@opencode/plugin"
import { createProviderController, type ConfiguredProvider, type Inventory } from "./catalog.js"
import { discoverInventory, type CatalogProvider, type ProviderDiscoveryFailure } from "./discovery.js"
import { parseProviderDiscoveryOptions, type ProviderDiscoveryOptions } from "./provider-config.js"
import { registerDiscoveryTools, type DiscoveryStatusInput, type DiscoveryStatusProviderReport, formatStatusReport } from "./tools.js"
import type { RefreshResult } from "./tools.js"
import { createV2StorageCache } from "./storage-cache.js"
import { discoveryCacheKey, isDiscoveryCacheFresh, sanitizeSensitiveFields } from "../core/discovery-cache.js"
import { resolveProviderCredentialDetails } from "./credential-resolver.js"
import { DiscoveryRpcDefinition, type RpcCacheEntry } from "./rpc.js"
import { applyModelOverride, deleteModelOverride, listModelOverrides, setModelOverride } from "./overrides.js"

const DISCOVERY_EVENT_TYPES = [
  "config.updated",
  "credential.updated",
  "credential.switched",
  "integration.updated",
  "provider.updated",
  "plugin.updated",
] as const

export function integrationID(providerID: string): string {
  return providerID
}

interface ListedProvider {
  readonly id?: unknown
  readonly name?: unknown
  readonly package?: unknown
  readonly settings?: unknown
  readonly integrationID?: unknown
  readonly experimental?: unknown
}

function providerList(value: unknown): ListedProvider[] {
  const entries = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as { data?: unknown }).data)
      ? (value as { data: unknown[] }).data
      : []
  return entries.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return []
    const record = entry as { provider?: unknown }
    const provider = record.provider && typeof record.provider === "object" ? record.provider : entry
    return [provider as ListedProvider]
  })
}

// OpenCode 2.6 forwards unknown provider settings to the model API. Keep the
// discovery options private and discard removed entries on every catalog rebuild.
function registerDiscoveryFilter(
  registry: Plugin.Context["provider"],
  capturedOptions: Map<string, unknown>,
) {
  return registry.transform((editor) => {
    capturedOptions.clear()
    for (const { provider } of editor.list()) {
      const options = provider.settings?.modelsDiscovery
      if (options === undefined) continue

      capturedOptions.set(provider.id, options)
      editor.update(provider.id, (draft) => {
        delete draft.settings?.modelsDiscovery
      })
    }
  })
}

async function hasExposedDiscoverySettings(ctx: Plugin.Context): Promise<boolean> {
  const listInput = ctx.location ? { location: ctx.location } : undefined
  try {
    for (const entry of providerList(await ctx.provider.list(listInput as never))) {
      if (!entry.settings || typeof entry.settings !== "object" || Array.isArray(entry.settings)) continue
      if ((entry.settings as Record<string, unknown>).modelsDiscovery !== undefined) return true
    }
  } catch {
    // Ignore transient listing failures during host reloads.
  }
  return false
}

async function configuredProviders(
  ctx: Plugin.Context,
  capturedOptions: ReadonlyMap<string, unknown>,
  skipFallbackReload: boolean,
): Promise<{
  hasDiscoverySettings: boolean
  providers: ConfiguredProvider[]
  discovery: Map<string, ProviderDiscoveryOptions>
}> {
  const fromList = (listed: ListedProvider[]) => {
    const providers: ConfiguredProvider[] = []
    const discovery = new Map<string, ProviderDiscoveryOptions>()
    let hasDiscoverySettings = false

    for (const entry of listed) {
      if (!entry.settings || typeof entry.settings !== "object" || Array.isArray(entry.settings)) continue
      const settings = entry.settings as Record<string, unknown>
      if (settings.modelsDiscovery !== undefined) hasDiscoverySettings = true

      if (typeof entry.id !== "string" || typeof entry.package !== "string") continue
      const options = settings.modelsDiscovery === undefined
        ? capturedOptions.get(entry.id)
        : settings.modelsDiscovery
      const parsed = parseProviderDiscoveryOptions(options)
      if (!parsed) continue
      const experimental = entry.experimental && typeof entry.experimental === "object" && !Array.isArray(entry.experimental)
        ? (entry.experimental as { identity?: unknown })
        : undefined
      const identity = typeof experimental?.identity === "string" && experimental.identity.trim().length > 0
        ? experimental.identity.trim()
        : undefined
      const providerIntegrationID = typeof entry.integrationID === "string" && entry.integrationID.trim().length > 0
        ? entry.integrationID.trim()
        : undefined
      providers.push({
        id: entry.id,
        name: typeof entry.name === "string" ? entry.name : undefined,
        package: entry.package,
        settings,
        ...(providerIntegrationID ? { integrationID: providerIntegrationID } : {}),
        ...(identity ? { identity } : {}),
        ...(parsed.identityToken ? { identityToken: parsed.identityToken } : {}),
        pruneMissing: parsed.pruneMissing,
      })
      discovery.set(entry.id, parsed)
    }
    return { providers, discovery, hasDiscoverySettings }
  }

  const listInput = ctx.location ? { location: ctx.location } : undefined
  try {
    let configured = fromList(providerList(await ctx.provider.list(listInput as never)))
    if (!skipFallbackReload && !configured.hasDiscoverySettings && capturedOptions.size === 0 && configured.providers.length === 0) {
      await ctx.provider.reload()
      configured = fromList(providerList(await ctx.provider.list(listInput as never)))
    }
    return configured
  } catch {
    // Provider listing is unavailable; discovery remains inactive for this setup.
  }

  return { providers: [], discovery: new Map(), hasDiscoverySettings: false }
}

async function resolveProviderCredentials(
  ctx: Plugin.Context,
  providers: readonly ConfiguredProvider[],
): Promise<{
  readonly discoveryProviders: CatalogProvider[]
  readonly catalogProviders: ConfiguredProvider[]
}> {
  const results = await Promise.all(providers.map(async (provider) => {
    const resolved = await resolveProviderCredentialDetails(ctx, provider, integrationID)
    return {
      discovery: {
        ...provider,
        apiKey: resolved?.token,
        ...(resolved?.connectionID ? { connectionID: resolved.connectionID } : {}),
      },
      catalog: { ...provider, apiKey: resolved && !resolved.dynamic ? resolved.token : undefined },
    }
  }))
  return {
    discoveryProviders: results.map((item) => item.discovery),
    catalogProviders: results.map((item) => item.catalog),
  }
}

export async function setupV2(ctx: Plugin.Context): Promise<() => void> {
  const providers: ConfiguredProvider[] = []
  const discovery = new Map<string, ProviderDiscoveryOptions>()
  const capturedOptions = new Map<string, unknown>()
  let filterRegistration: ReturnType<typeof registerDiscoveryFilter> | undefined
  const controller = createProviderController(ctx, providers, integrationID)
  let baselineInventory: Inventory = new Map()
  let transformsRegistration: Promise<void> | undefined
  const providerFailures = new Map<string, ProviderDiscoveryFailure>()
  let rpcRegistration: any

  const ensureTransformsRegistered = async (): Promise<void> => {
    if (!transformsRegistration) {
      transformsRegistration = Promise.all([
        ctx.integration.transform((draft) => {
          for (const provider of providers) {
            if (provider.identity) continue
            const id = (provider.settings.integrationID as string | undefined) ?? provider.integrationID ?? integrationID(provider.id)
            if (!draft.get(id)) {
              draft.update(id, (current) => {
                current.id = id
                current.name = provider.name ?? provider.id
              })
            }
            draft.method.update({
              integrationID: id,
              method: { type: "key", label: "API key" },
            })
          }
        }),
        ctx.provider.transform(controller.transform),
      ]).then(async () => {
        try {
          await ctx.integration.reload()
        } catch {
          // Non-fatal if integration reload is unsupported
        }
      })
    }
    await transformsRegistration
  }

  const reappendDiscoveryFilter = async (): Promise<void> => {
    if (filterRegistration) {
      const existing = await filterRegistration
      if (typeof existing?.dispose !== "function") return
      filterRegistration = undefined
      await existing.dispose()
    }
    const next = registerDiscoveryFilter(ctx.provider, capturedOptions)
    filterRegistration = next
    await next
  }

  const syncConfiguredProviders = async (skipFallbackReload = false): Promise<boolean> => {
    const configured = await configuredProviders(ctx, capturedOptions, skipFallbackReload)

    // The host applies config after the catalog transform. Append (or re-append after a
    // partial plugin reload of opencode.config.provider) whenever settings are visible,
    // even when discovery is explicitly disabled.
    if (configured.hasDiscoverySettings) {
      await reappendDiscoveryFilter()
    }

    providers.splice(0, providers.length, ...configured.providers)
    discovery.clear()
    for (const [id, options] of configured.discovery) discovery.set(id, options)

    await ensureTransformsRegistered()
    return configured.providers.length > 0
  }

  const refreshInventoryInternal = async (
    force?: boolean,
    options?: { readonly emitEvents?: boolean },
  ): Promise<RefreshResult> => {
    const { discoveryProviders, catalogProviders } = await resolveProviderCredentials(ctx, providers)
    providers.splice(0, providers.length, ...catalogProviders)
    const currentFailures = new Map<string, ProviderDiscoveryFailure>()
    const discoveredInventory = await discoverInventory(
      discoveryProviders,
      discovery,
      fetch,
      ctx.storage ? createV2StorageCache(ctx.storage) : undefined,
      {
        force,
        onFailure: (failure) => {
          currentFailures.set(failure.providerID, failure)
        },
      }
    )
    for (const provider of discoveryProviders) {
      const failure = currentFailures.get(provider.id)
      if (failure) {
        providerFailures.set(provider.id, failure)
        if (options?.emitEvents && rpcRegistration?.events?.emit) {
          rpcRegistration.events.emit("discoveryFailed", failure).catch(() => {})
        }
      } else {
        providerFailures.delete(provider.id)
      }
    }
    for (const providerID of [...providerFailures.keys()]) {
      if (!discoveryProviders.some((provider) => provider.id === providerID)) baselineInventory.delete(providerID)
      if (!discoveryProviders.some((provider) => provider.id === providerID)) providerFailures.delete(providerID)
    }
    const previousInventory = controller.getInventory()
    const inventory: Inventory = new Map()
    for (const provider of discoveryProviders) {
      const discovered = discoveredInventory.get(provider.id)
      if (discovered) {
        inventory.set(provider.id, discovered)
        baselineInventory.set(provider.id, new Map(discovered))
      } else {
        // A failed request is represented by a missing provider entry. Keep the
        // last known inventory so a transient outage does not erase models.
        inventory.set(provider.id, previousInventory.get(provider.id) ?? new Map())
      }
    }
    const storedOverrides = await listModelOverrides(ctx.storage)
    const overrideByModel = new Map(storedOverrides.map((override) => [`${override.providerID}:${override.modelID}`, override]))
    for (const [providerID, models] of inventory) {
      for (const [modelID, model] of models) {
        const override = overrideByModel.get(`${providerID}:${modelID}`) ?? overrideByModel.get(`${providerID}:${model.modelID}`)
        if (override) models.set(modelID, applyModelOverride(model as unknown as Record<string, unknown>, override) as unknown as typeof model)
      }
    }
    await controller.replaceInventory(inventory)
    const status = controller.status()
    return {
      providers: status.providers,
      models: status.models,
      failures: [...currentFailures.values()],
    }
  }

  let activeRefresh: Promise<RefreshResult> | undefined
  let pendingRefreshForce = false

  const refreshFromCurrentConfig = (
    force?: boolean,
    reloadProviderConfig = false,
    options?: { readonly emitEvents?: boolean; readonly skipFallbackReload?: boolean },
  ): Promise<RefreshResult> => {
    if (force) pendingRefreshForce = true
    if (activeRefresh) {
      return activeRefresh.then(() => refreshFromCurrentConfig(pendingRefreshForce, reloadProviderConfig, options))
    }
    const runForce = force || pendingRefreshForce
    pendingRefreshForce = false
    activeRefresh = (async () => {
      try {
        // Configuration events update the host provider registry asynchronously, so
        // reload it before listing providers. A normal discovery refresh must not do
        // this first: the host can rebuild its catalog with an empty inventory while
        // the new models request is still in flight, causing a transient 404.
        if (reloadProviderConfig) await ctx.provider.reload()
        await syncConfiguredProviders(reloadProviderConfig || options?.skipFallbackReload === true)
        return await refreshInventoryInternal(runForce, options)
      } finally {
        activeRefresh = undefined
      }
    })()
    return activeRefresh
  }

  const reconcileExposedDiscoverySettings = (
    options?: { readonly emitEvents?: boolean },
  ): Promise<RefreshResult> => {
    if (activeRefresh) {
      return activeRefresh.then(() => reconcileExposedDiscoverySettings(options))
    }
    activeRefresh = (async () => {
      try {
        await syncConfiguredProviders(true)
        const currentInventory = controller.getInventory()
        if (providers.some((provider) => !currentInventory.has(provider.id))) {
          return await refreshInventoryInternal(false, options)
        }
        const status = controller.status()
        return {
          providers: status.providers,
          models: status.models,
          failures: [...providerFailures.values()],
        }
      } finally {
        activeRefresh = undefined
      }
    })()
    return activeRefresh
  }

  const collectStatus = async (options?: DiscoveryStatusInput): Promise<DiscoveryStatusProviderReport[]> => {
    const inventory = controller.getInventory()
    const reports: DiscoveryStatusProviderReport[] = []
    const storageBackend = ctx.storage ? createV2StorageCache(ctx.storage) : undefined

    for (const provider of providers) {
      const providerDiscoveryOptions = discovery.get(provider.id)
        const modelsMap = inventory.get(provider.id)
        const models = modelsMap ? [...modelsMap.values()] : []
      const cacheConfig = providerDiscoveryOptions?.cache

      let storageCacheInfo: DiscoveryStatusProviderReport["storageCache"] | undefined
      if (storageBackend) {
        const cacheKey = discoveryCacheKey("opencode.models-discovery.v2", provider.id)
        try {
          const raw = await storageBackend.get(cacheKey)
          const entry = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined
          if (entry && entry.version === 1) {
            const fetchedAt = typeof entry.fetchedAt === "string" ? entry.fetchedAt : undefined
            const ttl = cacheConfig?.ttlSeconds ?? 86400
            const fresh = fetchedAt ? isDiscoveryCacheFresh(fetchedAt, ttl) : false
            const rawModels = Array.isArray(entry.rawModels) ? (entry.rawModels as readonly Record<string, unknown>[]) : []
            const enrichments = entry.enrichments && typeof entry.enrichments === "object" ? (entry.enrichments as Record<string, unknown>) : {}

            storageCacheInfo = {
              exists: true,
              fresh,
              fetchedAt,
              rawModelCount: rawModels.length,
              rawModels: options?.rawCache ? sanitizeSensitiveFields(rawModels) as readonly Record<string, unknown>[] : undefined,
              enrichments: options?.rawCache ? sanitizeSensitiveFields(enrichments) as Record<string, unknown> : undefined,
            }
          } else {
            storageCacheInfo = { exists: false, fresh: false }
          }
        } catch {
          storageCacheInfo = { exists: false, fresh: false }
        }
      }

      reports.push({
        id: provider.id,
        name: provider.name,
        enabled: providerDiscoveryOptions?.enabled ?? false,
        cacheConfig,
        storageCache: storageCacheInfo,
        models,
        error: providerFailures.get(provider.id),
      })
    }

    return options?.providerID ? reports.filter((provider) => provider.id === options.providerID) : reports
  }

  const inspectStatus = async (options?: DiscoveryStatusInput): Promise<string> =>
    formatStatusReport(await collectStatus(options), options)

  await ensureTransformsRegistered()
  await registerDiscoveryTools(ctx, refreshFromCurrentConfig, inspectStatus)

  if (ctx.rpc && typeof ctx.rpc.register === "function") {
    rpcRegistration = await ctx.rpc.register(DiscoveryRpcDefinition, {
      status: async (rawInput) => {
        const input = rawInput as DiscoveryStatusInput | undefined
        await syncConfiguredProviders()
        const reports = await collectStatus(input)
        const overrides = await listModelOverrides(ctx.storage, input?.providerID)
        const overrideByModel = new Map(overrides.map((override) => [`${override.providerID}:${override.modelID}`, override]))
        return {
          report: formatStatusReport(reports, input),
          providers: reports.map((provider) => ({
            id: provider.id,
            name: provider.name ?? provider.id,
            modelCount: provider.models.length,
            ...(provider.error ? { error: provider.error } : {}),
            models: provider.models.map((model) => {
              const baseline = baselineInventory.get(provider.id)?.get(model.id) ?? baselineInventory.get(provider.id)?.get(model.modelID)
              const override = overrideByModel.get(`${provider.id}:${model.id}`) ?? overrideByModel.get(`${provider.id}:${model.modelID}`)
              return {
                id: model.id,
                name: model.name,
                ...(baseline ? {
                  defaultValues: {
                    name: baseline.name,
                    limit: baseline.limit,
                    capabilities: baseline.capabilities,
                    ...(baseline.reasoning !== undefined ? { reasoning: baseline.reasoning } : {}),
                    ...(baseline.attachment !== undefined ? { attachment: baseline.attachment } : {}),
                  },
                } : {}),
                detail: [
                  `Model: ${model.name}`,
                  "",
                  "Identity",
                  `  Provider: ${provider.name ?? provider.id} (${provider.id})`,
                  `  Model ID: ${model.id}`,
                  `  API Model ID: ${model.modelID}`,
                  "",
                  "Limits",
                  `  Context: ${model.limit.context.toLocaleString()}`,
                  `  Output: ${model.limit.output.toLocaleString()}`,
                  `  Input: ${model.limit.input?.toLocaleString() ?? "unknown"}`,
                  "",
                  "Capabilities",
                  `  Tools: ${model.capabilities.tools ? "yes" : "no"}`,
                  `  Reasoning: ${model.reasoning === undefined ? "unknown" : model.reasoning ? "yes" : "no"}`,
                  `  Attachments: ${model.attachment === undefined ? "unknown" : model.attachment ? "yes" : "no"}`,
                  `  Input: ${model.capabilities.input.join(", ") || "unknown"}`,
                  `  Output: ${model.capabilities.output.join(", ") || "unknown"}`,
                  `  Variants: ${model.variants?.map((variant) => variant.id).join(", ") || "none"}`,
                  ...(override
                    ? ["", "Override", `  Updated: ${override.updatedAt ?? "unknown"}`, `  Fields: ${Object.keys(override.patch ?? {}).join(", ")}`]
                    : []),
                ].join("\n"),
                ...(override ? { override } : {}),
              }
            }),
          })),
        }
      },
      refresh: async (rawInput) => {
        const input = rawInput as { readonly force?: boolean } | undefined
        const result = await refreshFromCurrentConfig(input?.force === true)
        return {
          providers: result.providers,
          models: result.models,
          failures: result.failures ?? [],
        }
      },
      cacheInspect: async (rawInput) => {
        const input = rawInput as { readonly providerID?: string } | undefined
        await syncConfiguredProviders()
        const storageBackend = ctx.storage ? createV2StorageCache(ctx.storage) : undefined
        const targetProviders = input?.providerID
          ? providers.filter((p) => p.id === input.providerID)
          : providers
        const entries: RpcCacheEntry[] = []

        if (input?.providerID && targetProviders.length === 0) {
          if (storageBackend) {
            const cacheKey = discoveryCacheKey("opencode.models-discovery.v2", input.providerID)
            try {
              const raw = await storageBackend.get(cacheKey)
              const entry = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined
              if (entry && entry.version === 1) {
                const fetchedAt = typeof entry.fetchedAt === "string" ? entry.fetchedAt : undefined
                const rawModels = Array.isArray(entry.rawModels) ? entry.rawModels : []
                entries.push({
                  providerID: input.providerID,
                  status: fetchedAt ? (isDiscoveryCacheFresh(fetchedAt, 86400) ? "fresh" : "expired") : "expired",
                  ...(fetchedAt ? { fetchedAt } : {}),
                  ttlSeconds: 86400,
                  modelCount: rawModels.length,
                })
              } else {
                entries.push({ providerID: input.providerID, status: entry ? "corrupt" : "empty" })
              }
            } catch {
              entries.push({ providerID: input.providerID, status: "corrupt" })
            }
          } else {
            entries.push({ providerID: input.providerID, status: "empty" })
          }
          return { entries }
        }

        for (const provider of targetProviders) {
          const providerDiscoveryOptions = discovery.get(provider.id)
          const cacheConfig = providerDiscoveryOptions?.cache
          if (!storageBackend || !cacheConfig?.enabled) {
            entries.push({ providerID: provider.id, status: "empty" })
            continue
          }
          const cacheKey = discoveryCacheKey("opencode.models-discovery.v2", provider.id)
          try {
            const raw = await storageBackend.get(cacheKey)
            const entry = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined
            if (entry && entry.version === 1) {
              const fetchedAt = typeof entry.fetchedAt === "string" ? entry.fetchedAt : undefined
              const ttl = cacheConfig.ttlSeconds ?? 86400
              const fresh = fetchedAt ? isDiscoveryCacheFresh(fetchedAt, ttl) : false
              const rawModels = Array.isArray(entry.rawModels) ? entry.rawModels : []
              entries.push({
                providerID: provider.id,
                status: fresh ? "fresh" : "expired",
                ...(fetchedAt ? { fetchedAt } : {}),
                ttlSeconds: ttl,
                modelCount: rawModels.length,
              })
            } else {
              entries.push({ providerID: provider.id, status: entry ? "corrupt" : "empty" })
            }
          } catch {
            entries.push({ providerID: provider.id, status: "corrupt" })
          }
        }
        return { entries }
      },
      cacheClear: async (rawInput) => {
        const input = rawInput as { readonly providerID?: string } | undefined
        const storageBackend = ctx.storage ? createV2StorageCache(ctx.storage) : undefined
        if (!storageBackend?.remove) return { cleared: 0 }

        await syncConfiguredProviders()
        let clearedCount = 0
        const targetIDs = input?.providerID
          ? [input.providerID]
          : providers.map((p) => p.id)

        for (const providerID of targetIDs) {
          const cacheKey = discoveryCacheKey("opencode.models-discovery.v2", providerID)
          try {
            await storageBackend.remove(cacheKey)
            clearedCount++
          } catch {
            // Ignore individual delete errors
          }
        }
        return { cleared: clearedCount }
      },
      overrideList: async (rawInput) => {
        const input = rawInput as { readonly providerID?: string } | undefined
        return { overrides: await listModelOverrides(ctx.storage, input?.providerID) }
      },
      overrideSet: async (rawInput) => {
        const input = rawInput as { readonly providerID: string; readonly modelID: string; readonly patch: Record<string, unknown>; readonly enabled?: boolean }
        const override = await setModelOverride(ctx.storage, input)
        await refreshFromCurrentConfig(true)
        return { success: true, override }
      },
      overrideDelete: async (rawInput) => {
        const input = rawInput as { readonly providerID: string; readonly modelID: string }
        const deleted = await deleteModelOverride(ctx.storage, input.providerID, input.modelID)
        await refreshFromCurrentConfig(true)
        return { success: deleted }
      },
    })
  }

  await refreshFromCurrentConfig()

  const abort = new AbortController()
  if (providers.length === 0 && capturedOptions.size === 0) {
    void (async () => {
      for (let attempt = 0; attempt < 10 && !abort.signal.aborted; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        if (abort.signal.aborted || providers.length > 0 || capturedOptions.size > 0) {
          break
        }
        const result = await refreshFromCurrentConfig(undefined, false, { skipFallbackReload: true })
        if (result.providers > 0 || capturedOptions.size > 0) {
          break
        }
      }
    })()
  }
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: abort.signal, types: DISCOVERY_EVENT_TYPES })) {
        // The stream carries every location's events. Match like the host does; unlocated events are global.
        const origin: { readonly directory: string; readonly workspaceID?: string } | undefined = event.location
        if (
          origin && ctx.location &&
          (origin.directory !== ctx.location.directory || origin.workspaceID !== ctx.location.workspaceID)
        ) continue
        if (
          event.type === "config.updated" ||
          event.type === "credential.updated" ||
          event.type === "credential.switched" ||
          event.type === "integration.updated"
        ) {
          try {
            // Configuration and credential updates are delivered independently from the provider
            // registry. Reload the registry first so provider.list() observes the
            // new state before rebuilding the discovery inventory.
            await refreshFromCurrentConfig(undefined, true, { emitEvents: true })
          } catch {
            if (!abort.signal.aborted) {
              // should not happen, but if it does, we don't want to crash the plugin
            }
          }
        } else if (event.type === "provider.updated" || event.type === "plugin.updated") {
          try {
            // Partial plugin reloads can restart opencode.config.provider while keeping this
            // plugin alive, appending the host config transform after our filter. Re-append
            // the filter (and restore any transiently dropped inventory) only when raw
            // modelsDiscovery leaks back into provider.list().
            if (await hasExposedDiscoverySettings(ctx)) {
              await reconcileExposedDiscoverySettings({ emitEvents: true })
            }
          } catch {
            if (!abort.signal.aborted) {
              // should not happen, but if it does, we don't want to crash the plugin
            }
          }
        }
      }
    } catch {
      if (!abort.signal.aborted) {
        // should not happen, but if it does, we don't want to crash the plugin
      }
    }
})()

  return () => abort.abort()
}

export default Plugin.define({
  id: "opencode.models-discovery",
  setup: setupV2,
})

export { createProviderController, type DiscoveredV2Model, type Inventory } from "./catalog.js"
