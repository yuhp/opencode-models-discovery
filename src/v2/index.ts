import { Plugin } from "@opencode/plugin"
import { createProviderController, type ConfiguredProvider, type Inventory } from "./catalog.js"
import { discoverInventory, type CatalogProvider, type ProviderDiscoveryFailure, type ProviderDiscoveryResult } from "./discovery.js"
import {
  DEFAULT_V2_CACHE_TTL_SECONDS,
  DEFAULT_V2_STALE_TTL_SECONDS,
  parseProviderDiscoveryOptions,
  type ProviderDiscoveryOptions,
} from "./provider-config.js"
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
  skipFallbackReload = false,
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
    // `provider.apiKey` may be the result of an earlier connection lookup. Do
    // not let that copied value shadow a rotated connection credential on the
    // next refresh; explicit settings remain authoritative.
    const resolutionProvider = typeof provider.settings.apiKey === "string" && provider.settings.apiKey.trim().length > 0
      ? provider
      : { ...provider, apiKey: undefined }
    const resolved = await resolveProviderCredentialDetails(ctx, resolutionProvider, integrationID)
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
  const provisional = new Set<string>()
  const startupRequests = new Map<string, AbortController>()
  const abort = new AbortController()
  let publications = Promise.resolve()
  let rpcRegistration: any

  const serialize = (operation: () => Promise<void>) => {
    const queued = publications.then(operation)
    publications = queued.catch(() => {})
    return queued
  }

  const invalidateStartup = (ids: Iterable<string> = [...startupRequests.keys()]) => {
    for (const id of ids) {
      startupRequests.get(id)?.abort()
      startupRequests.delete(id)
    }
  }

  const publish = async (inventory: Inventory, isCurrent = () => true) => {
    const storedOverrides = await listModelOverrides(ctx.storage)
    if (!isCurrent()) return
    const overrideByModel = new Map(storedOverrides.map((override) => [`${override.providerID}:${override.modelID}`, override]))
    for (const [providerID, models] of inventory) {
      for (const [modelID, model] of models) {
        const override = overrideByModel.get(`${providerID}:${modelID}`) ?? overrideByModel.get(`${providerID}:${model.modelID}`)
        if (override) models.set(modelID, applyModelOverride(model as unknown as Record<string, unknown>, override) as unknown as typeof model)
      }
    }
    await controller.replaceInventory(inventory, provisional)
  }

  const recordFailure = (failure: ProviderDiscoveryFailure, emit?: boolean) => {
    providerFailures.set(failure.providerID, failure)
    if (emit && rpcRegistration?.events?.emit) {
      rpcRegistration.events.emit("discoveryFailed", failure).catch(() => {})
    }
  }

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

  // Only refresh operations may replace the providers used by the catalog
  // transform. Read-only RPCs must keep resolved credentials intact while
  // startup discovery is still publishing results.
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
    options?: { readonly emitEvents?: boolean; readonly startup?: boolean },
  ): Promise<RefreshResult> => {
    const { discoveryProviders, catalogProviders } = await resolveProviderCredentials(ctx, providers)
    providers.splice(0, providers.length, ...catalogProviders)
    const previousInventory = controller.getInventory()
    const currentFailures = new Map<string, ProviderDiscoveryFailure>()
    const pending = new Map<string, Promise<ProviderDiscoveryResult>>()
    const owners = new Map<string, AbortController>()
    const provisionalHits = new Set<string>()
    const storage = ctx.storage ? createV2StorageCache(ctx.storage) : undefined
    const isStartup = Boolean(options?.startup && !force)
    if (isStartup) {
      for (const provider of discoveryProviders) {
        const owner = new AbortController()
        owners.set(provider.id, owner)
        startupRequests.set(provider.id, owner)
      }
    }
    const discoveredInventory = await discoverInventory(
      discoveryProviders,
      discovery,
      fetch,
      storage,
      {
        force,
        onProvisionalCache: (id) => provisionalHits.add(id),
        canUseStaleFallback: (id) => {
          const existing = previousInventory.get(id)
          return !existing || existing.size === 0 || provisional.has(id)
        },
        startup: isStartup ? {
          signalFor: (id) => owners.get(id)!.signal,
          defer: (id, result) => pending.set(id, result),
          persist: (id, write) => serialize(async () => {
            if (!owners.get(id)?.signal.aborted) await write()
          }),
        } : undefined,
        onFailure: (failure) => {
          currentFailures.set(failure.providerID, failure)
        },
      },
    )

    const startupAborted = isStartup && owners.size > 0 && [...owners.values()].every((owner) => owner.signal.aborted)
    if (startupAborted) {
      for (const [id, owner] of owners) {
        if (startupRequests.get(id) === owner) startupRequests.delete(id)
      }
      const status = controller.status()
      return {
        providers: status.providers,
        models: status.models,
        failures: [...currentFailures.values()],
      }
    }

    for (const provider of discoveryProviders) {
      const failure = currentFailures.get(provider.id)
      if (failure) {
        recordFailure(failure, options?.emitEvents)
      } else {
        providerFailures.delete(provider.id)
      }
    }
    const resolvedIDs = new Set(discoveryProviders.map((provider) => provider.id))
    for (const id of [...baselineInventory.keys()]) if (!resolvedIDs.has(id)) baselineInventory.delete(id)
    for (const id of [...providerFailures.keys()]) if (!resolvedIDs.has(id)) providerFailures.delete(id)
    for (const id of [...provisional]) if (!resolvedIDs.has(id)) provisional.delete(id)

    const inventory: Inventory = new Map()
    for (const provider of discoveryProviders) {
      const discovered = owners.get(provider.id)?.signal.aborted ? undefined : discoveredInventory.get(provider.id)
      if (discovered) {
        if (provisionalHits.has(provider.id)) provisional.add(provider.id)
        else provisional.delete(provider.id)
        inventory.set(provider.id, discovered)
        baselineInventory.set(provider.id, new Map(discovered))
      } else {
        // A failed request is represented by a missing provider entry. Keep the
        // last known inventory so a transient outage does not erase models.
        inventory.set(provider.id, previousInventory.get(provider.id) ?? new Map())
      }
    }
    await serialize(() => publish(inventory, () => !abort.signal.aborted))

    for (const [id, owner] of owners) {
      const result = pending.get(id)
      if (!result) {
        if (startupRequests.get(id) === owner) startupRequests.delete(id)
        continue
      }
      const isCurrent = () => !abort.signal.aborted && !owner.signal.aborted && startupRequests.get(id) === owner
      void result.then((outcome) => serialize(async () => {
        if (!isCurrent()) return
        if (outcome.failure) recordFailure(outcome.failure, true)
        if (outcome.models) {
          if (provisionalHits.has(id) && outcome.degraded) return
          await outcome.persist?.()
          if (!isCurrent()) return
          providerFailures.delete(id)
          provisional.delete(id)
          baselineInventory.set(id, new Map(outcome.models))
          const next = controller.getInventory()
          next.set(id, new Map(outcome.models))
          for (const [providerID, models] of baselineInventory) {
            if (providerID !== id && next.has(providerID)) next.set(providerID, new Map(models))
          }
          await publish(next, isCurrent)
        }
      })).catch(() => {}).finally(() => {
        if (startupRequests.get(id) === owner) startupRequests.delete(id)
      })
    }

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
    options?: { readonly emitEvents?: boolean; readonly startup?: boolean; readonly skipFallbackReload?: boolean },
  ): Promise<RefreshResult> => {
    if (force) pendingRefreshForce = true
    if (activeRefresh) {
      return activeRefresh.then(() => refreshFromCurrentConfig(pendingRefreshForce, reloadProviderConfig, options))
    }
    if (!force && !reloadProviderConfig && !options?.startup && startupRequests.size > 0) {
      return (async () => {
        const { catalogProviders } = await resolveProviderCredentials(ctx, providers)
        providers.splice(0, providers.length, ...catalogProviders)
        // A credential-only refresh can happen while startup discovery is still
        // completing. Reapply the catalog transform so rotated or revoked key
        // headers are reflected immediately, even when the host reload does not
        // replay transforms in the same turn.
        await ctx.provider.transform(controller.transform)
        await ctx.provider.reload()
        const status = controller.status()
        return { providers: status.providers, models: status.models, failures: [...providerFailures.values()] }
      })()
    }
    const runForce = force || pendingRefreshForce
    pendingRefreshForce = false
    activeRefresh = (async () => {
      try {
        if (!options?.startup) invalidateStartup()
        await publications
        // Configuration events update the host provider registry asynchronously, so
        // reload it before listing providers. A normal discovery refresh must not do
        // this first: the host can rebuild its catalog with an empty inventory while
        // the new models request is still in flight, causing a transient 404.
        if (reloadProviderConfig) await ctx.provider.reload()
        await syncConfiguredProviders(reloadProviderConfig || options?.skipFallbackReload === true)
        return await refreshInventoryInternal(runForce, options)
      } finally { activeRefresh = undefined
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
        await publications
        await syncConfiguredProviders(true)
        const currentInventory = controller.getInventory()
        if (providers.some((provider) => !currentInventory.has(provider.id) && !startupRequests.has(provider.id))) {
          return await refreshInventoryInternal(false, options)
        }
        const { catalogProviders } = await resolveProviderCredentials(ctx, providers)
        providers.splice(0, providers.length, ...catalogProviders)
        const status = controller.status()
        return {
          providers: status.providers,
          models: status.models,
          failures: [...providerFailures.values()],
        }
      } finally { activeRefresh = undefined
      }
    })()
    return activeRefresh
  }

  const collectStatus = async (
    options?: DiscoveryStatusInput,
    configured: {
      readonly providers: readonly ConfiguredProvider[]
      readonly discovery: ReadonlyMap<string, ProviderDiscoveryOptions>
    } = { providers, discovery },
  ): Promise<DiscoveryStatusProviderReport[]> => {
    const inventory = controller.getInventory()
    const reports: DiscoveryStatusProviderReport[] = []
    const storageBackend = ctx.storage ? createV2StorageCache(ctx.storage) : undefined

    for (const provider of configured.providers) {
      const providerDiscoveryOptions = configured.discovery.get(provider.id)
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
            const ttl = cacheConfig?.ttlSeconds ?? DEFAULT_V2_CACHE_TTL_SECONDS
            const staleTtl = cacheConfig?.staleTtlSeconds ?? DEFAULT_V2_STALE_TTL_SECONDS
            const now = Date.now()
            const fresh = fetchedAt ? isDiscoveryCacheFresh(fetchedAt, ttl, now) : false
            const stale = !fresh && Boolean(fetchedAt && staleTtl > ttl && isDiscoveryCacheFresh(fetchedAt, staleTtl, now))
            const rawModels = Array.isArray(entry.rawModels) ? (entry.rawModels as readonly Record<string, unknown>[]) : []
            const enrichments = entry.enrichments && typeof entry.enrichments === "object" ? (entry.enrichments as Record<string, unknown>) : {}

            storageCacheInfo = {
              exists: true,
              fresh,
              stale,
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
        const configured = await configuredProviders(ctx, capturedOptions, true)
        const reports = await collectStatus(input, configured)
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
        const configured = await configuredProviders(ctx, capturedOptions, true)
        const storageBackend = ctx.storage ? createV2StorageCache(ctx.storage) : undefined
        const targetProviders = input?.providerID
          ? configured.providers.filter((p) => p.id === input.providerID)
          : configured.providers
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
                const now = Date.now()
                const fresh = Boolean(fetchedAt && isDiscoveryCacheFresh(fetchedAt, DEFAULT_V2_CACHE_TTL_SECONDS, now))
                const stale = Boolean(!fresh && fetchedAt && isDiscoveryCacheFresh(fetchedAt, DEFAULT_V2_STALE_TTL_SECONDS, now))
                entries.push({
                  providerID: input.providerID,
                  status: fresh ? "fresh" : stale ? "stale" : "expired",
                  ...(fetchedAt ? { fetchedAt } : {}),
                  ttlSeconds: DEFAULT_V2_CACHE_TTL_SECONDS,
                  staleTtlSeconds: DEFAULT_V2_STALE_TTL_SECONDS,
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
          const providerDiscoveryOptions = configured.discovery.get(provider.id)
          const cacheConfig = providerDiscoveryOptions?.cache
          if (!storageBackend || !cacheConfig?.enabled) {
            entries.push({ providerID: provider.id, status: "empty" })
            continue
          }
          const { ttlSeconds, staleTtlSeconds } = cacheConfig
          const policy = staleTtlSeconds > ttlSeconds
            ? { ttlSeconds, staleTtlSeconds }
            : { ttlSeconds }
          const cacheKey = discoveryCacheKey("opencode.models-discovery.v2", provider.id)
          try {
            const raw = await storageBackend.get(cacheKey)
            const entry = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined
            if (entry && entry.version === 1) {
              const fetchedAt = typeof entry.fetchedAt === "string" ? entry.fetchedAt : undefined
              const now = Date.now()
              const fresh = Boolean(fetchedAt && isDiscoveryCacheFresh(fetchedAt, ttlSeconds, now))
              const stale = Boolean(!fresh && fetchedAt && staleTtlSeconds > ttlSeconds && isDiscoveryCacheFresh(fetchedAt, staleTtlSeconds, now))
              const rawModels = Array.isArray(entry.rawModels) ? entry.rawModels : []
              entries.push({
                providerID: provider.id,
                status: fresh ? "fresh" : stale ? "stale" : "expired",
                ...(fetchedAt ? { fetchedAt } : {}),
                ...policy,
                modelCount: rawModels.length,
              })
            } else {
              entries.push({ providerID: provider.id, status: entry ? "corrupt" : "empty", ...policy })
            }
          } catch {
            entries.push({ providerID: provider.id, status: "corrupt", ...policy })
          }
        }
        return { entries }
      },
      cacheClear: async (rawInput) => {
        const input = rawInput as { readonly providerID?: string } | undefined
        const remove = ctx.storage ? createV2StorageCache(ctx.storage).remove : undefined
        if (!remove) return { cleared: 0 }

        const configured = await configuredProviders(ctx, capturedOptions, true)
        let clearedCount = 0
        const targetIDs = input?.providerID
          ? [input.providerID]
          : [...new Set([
              ...providers.map((p) => p.id),
              ...configured.providers.map((p) => p.id),
              ...startupRequests.keys(),
            ])]
        invalidateStartup(targetIDs)
        await serialize(async () => {
          for (const providerID of targetIDs) {
            const cacheKey = discoveryCacheKey("opencode.models-discovery.v2", providerID)
            try {
              await remove(cacheKey)
              clearedCount++
            } catch {
              // Ignore individual delete errors
            }
          }
        })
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

  await refreshFromCurrentConfig(undefined, false, { startup: true })

  if (providers.length === 0 && capturedOptions.size === 0) {
    void (async () => {
      for (let attempt = 0; attempt < 10 && !abort.signal.aborted; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        if (abort.signal.aborted || providers.length > 0 || capturedOptions.size > 0) {
          break
        }
        const result = await refreshFromCurrentConfig(undefined, false, { startup: true, skipFallbackReload: true })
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

  return () => {
    abort.abort()
    invalidateStartup()
  }
}

export default Plugin.define({
  id: "opencode.models-discovery",
  setup: setupV2,
})

export { createProviderController, type DiscoveredV2Model, type Inventory } from "./catalog.js"
