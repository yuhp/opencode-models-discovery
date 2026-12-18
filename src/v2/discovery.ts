/* eslint-disable no-console */
import { type ConfiguredProvider, type DiscoveredV2Model, type Inventory } from "./catalog.js"
import { type ProviderDiscoveryOptions } from "./provider-config.js"
import { mapToDiscoveredV2Model, usesGeneratedEfforts } from "../core/model-mapper.js"
import { discoverModelDrafts } from "../core/discovery-pipeline.js"
import { isDiscoveredRawModel } from "../core/model-types.js"
import { prepareModelEnricher, type ModelEnrichmentResult, type ModelEnricher, type ModelEnricherLogger } from "../core/model-enrichment.js"
import { createDiscoveryCacheEntry, discoveryCacheKey, isDiscoveryCacheFresh, readDiscoveryCache, serializeModelInfoAliases, writeDiscoveryCache, type DiscoveryCacheBackend, type DiscoveryCacheEntry } from "../core/discovery-cache.js"
import { resolveModelInfoEnricher } from "../core/enricher-resolver.js"
import { ModelInfoFormat } from "../types/plugin-config.js"
import { createModelsDevReader } from "../utils/models-dev-fetcher.js"

export interface DiscoveryLogger {
  warn(message: string, context?: Record<string, unknown>): void
  info?(message: string, context?: Record<string, unknown>): void
  debug?(message: string, context?: Record<string, unknown>): void
  error?(message: string, context?: Record<string, unknown>): void
}

const defaultLogger: DiscoveryLogger = {
  warn(message, context) {
    if (context && Object.keys(context).length > 0) {
      console.warn(`[opencode-models-discovery] ${message}`, context)
    } else {
      console.warn(`[opencode-models-discovery] ${message}`)
    }
  },
  info(message, context) {
    if (context && Object.keys(context).length > 0) {
      console.info(`[opencode-models-discovery] ${message}`, context)
    } else {
      console.info(`[opencode-models-discovery] ${message}`)
    }
  },
}

export interface ProviderDiscoveryFailure {
  readonly providerID: string
  readonly url?: string
  readonly status?: number
  readonly statusText?: string
  readonly message: string
  readonly isAuthError?: boolean
}

export interface CatalogProvider extends ConfiguredProvider {
  /** Ephemeral request credential resolved by the plugin refresh orchestration. */
  readonly apiKey?: string
}

function cachedEnricher(enrichments: Record<string, ModelEnrichmentResult>): ModelEnricher {
  return {
    enrich(model) {
      return enrichments[model.id] ?? {}
    },
  }
}

export interface ProviderDiscoveryResult {
  readonly models?: Map<string, DiscoveredV2Model>
  readonly failure?: ProviderDiscoveryFailure
  readonly retryable?: boolean
  readonly persist?: () => Promise<boolean>
}

async function waitForInitialResult(result: Promise<ProviderDiscoveryResult>, timeoutMs: number) {
  let timer: number | ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      result,
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export interface StartupDiscovery {
  readonly signalFor: (providerID: string) => AbortSignal
  readonly defer: (providerID: string, result: Promise<ProviderDiscoveryResult>) => void
  readonly persist: (providerID: string, write: () => Promise<boolean>) => Promise<void>
}

export async function discoverInventory(
  providers: readonly CatalogProvider[],
  discovery: ReadonlyMap<string, ProviderDiscoveryOptions>,
  fetcher: typeof fetch = fetch,
  storage?: DiscoveryCacheBackend,
  options?: {
    readonly force?: boolean
    readonly logger?: DiscoveryLogger
    readonly onFailure?: (failure: ProviderDiscoveryFailure) => void
    readonly onProvisionalCache?: (providerID: string) => void
    readonly startup?: StartupDiscovery
  },
): Promise<Inventory> {
  const inventory: Inventory = new Map()
  const logger = options?.logger ?? defaultLogger
  const modelsDev = createModelsDevReader()

  await Promise.all(providers.map(async (provider) => {
    const config = discovery.get(provider.id)
    if (!config) return

    const baseURL = typeof provider.settings.baseURL === "string" ? provider.settings.baseURL : undefined
    if (!baseURL) {
      logger.warn(`Model discovery skipped for provider "${provider.id}": missing or invalid settings.baseURL`, {
        provider: provider.id,
      })
      options?.onFailure?.({
        providerID: provider.id,
        message: "Missing or invalid settings.baseURL",
      })
      return
    }

    const cacheConfig = config.cache
    const cacheSupported = cacheConfig?.enabled === true && storage !== undefined
    const cacheReadable = cacheSupported && options?.force !== true
    const endpoint = config.endpoint
    const identity = {
      providerID: provider.id,
      baseURL,
      endpoint,
      modelInfoFormat: config.modelInfoFormat,
      modelInfoEndpoint: config.modelInfoEndpoint,
      modelInfoAliases: serializeModelInfoAliases(config.modelInfoAliases),
    }
    const cacheKey = discoveryCacheKey("opencode.models-discovery.v2", provider.id)
    const stored = cacheReadable
      ? await readDiscoveryCache(storage, cacheKey, identity, cacheConfig.ttlSeconds, cacheConfig.staleTtlSeconds)
      : undefined
    const now = Date.now()
    const fresh = stored && cacheConfig && isDiscoveryCacheFresh(stored.fetchedAt, cacheConfig.ttlSeconds, now)
    const cached = stored && cacheConfig && (fresh || isDiscoveryCacheFresh(stored.fetchedAt, cacheConfig.staleTtlSeconds, now))
      ? stored : undefined

    const resolvedApiKey = typeof provider.apiKey === "string" && provider.apiKey.trim().length > 0
      ? provider.apiKey.trim()
      : (typeof provider.settings.apiKey === "string" && provider.settings.apiKey.trim().length > 0 ? provider.settings.apiKey.trim() : undefined)

    let url: string
    try {
      url = new URL(endpoint, new URL(baseURL).origin).toString()
    } catch {
      options?.onFailure?.({ providerID: provider.id, message: "Invalid discovery URL" })
      return
    }
    const headers = new Headers({ accept: "application/json" })
    if (resolvedApiKey) headers.set("authorization", `Bearer ${resolvedApiKey}`)

    const failure = (error: unknown, retryable: boolean): ProviderDiscoveryResult => {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn(`Model discovery error for provider "${provider.id}"`, { provider: provider.id, url, error: message })
      return { failure: { providerID: provider.id, url, message }, retryable }
    }

    const load = async (signal?: AbortSignal) => {
      const modelInfoLogger: ModelEnricherLogger = {
        warn: (message, context) => logger.warn(message, context),
        info: (message, context) => logger.info?.(message, context),
      }
      const request: typeof fetch = signal
        ? (input, init) => fetcher(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal })
        : fetcher
      const [modelsResponse, enricher] = await Promise.all([
        fetcher(url, { headers, signal: signal ?? AbortSignal.timeout(config.timeoutMs) }),
        resolveModelInfoEnricher({
          baseURL,
          apiKey: resolvedApiKey,
          providerName: provider.id,
          modelsDevData: modelsDev.models,
          fetcher: request,
          logger: modelInfoLogger,
        }, {
          format: config.modelInfoFormat,
          endpoint: config.modelInfoEndpoint,
          filterNonChat: config.filterNonChat,
          timeoutMs: config.timeoutMs,
        }),
      ])
      return { modelsResponse, enricher }
    }

    const discover = async (cached: DiscoveryCacheEntry | undefined, signal?: AbortSignal): Promise<ProviderDiscoveryResult> => {
      let rawModels: readonly unknown[]
      let enricher: ModelEnricher | undefined
      if (cached) {
        rawModels = cached.rawModels
        enricher = cachedEnricher(cached.enrichments)
      } else {
        const loaded = await load(signal).catch((error: unknown) => failure(error, true))
        if (!("modelsResponse" in loaded)) return loaded
        const { modelsResponse } = loaded

        if (!modelsResponse.ok) {
          logger.warn(`Model discovery request failed for provider "${provider.id}"`, {
            provider: provider.id,
            url,
            status: modelsResponse.status,
            statusText: modelsResponse.statusText,
          })
          const isAuthError = modelsResponse.status === 401 || modelsResponse.status === 403
          const message = isAuthError
            ? `Authentication failed (HTTP ${modelsResponse.status}${modelsResponse.statusText ? ` ${modelsResponse.statusText}` : ""}). Please verify the API key.`
            : `Request failed with HTTP ${modelsResponse.status}${modelsResponse.statusText ? ` ${modelsResponse.statusText}` : ""}`
          return {
            failure: { providerID: provider.id, url, status: modelsResponse.status, statusText: modelsResponse.statusText, message, isAuthError },
            retryable: modelsResponse.status >= 500 && modelsResponse.status < 600,
          }
        }

        let payload: { data?: unknown; models?: unknown }
        try {
          payload = await modelsResponse.json()
        } catch (error) {
          return failure(error, true)
        }
        if (!Array.isArray(payload?.data)) {
          logger.warn(`Model discovery returned invalid payload for provider "${provider.id}": expected array in "data" property`, {
            provider: provider.id,
            url,
            payloadType: typeof payload,
            keys: payload && typeof payload === "object" && !Array.isArray(payload) ? Object.keys(payload) : undefined,
          })
          return { failure: { providerID: provider.id, url, message: 'Invalid response payload: expected array in "data" property' }, retryable: true }
        }
        rawModels = payload.data
        enricher = loaded.enricher
        await prepareModelEnricher(
          enricher,
          rawModels.filter(isDiscoveredRawModel).map((model) => model.id),
          { discoveryPayload: payload },
        )
      }

      const enrichments: Record<string, ModelEnrichmentResult> = {}
      const recordingEnricher: ModelEnricher | undefined = enricher && !cached
        ? { enrich(model, context) {
            const result = enricher!.enrich(model, context)
            enrichments[model.id] = result
            return result
          } }
        : enricher
      const drafts = discoverModelDrafts(rawModels, {
        filter: {
          includeBy: config.includeBy.map((filter) => ({ ...filter, match: filter.match ? new RegExp(filter.match) : undefined })),
          excludeBy: config.excludeBy.map((filter) => ({ ...filter, match: filter.match ? new RegExp(filter.match) : undefined })),
          includeRegex: config.includeRegex,
          excludeRegex: config.excludeRegex,
        },
        smartModelName: config.smartModelName,
        enricher: recordingEnricher,
        enrichmentContext: { filterNonChat: config.filterNonChat, modelInfoAliases: config.modelInfoAliases },
      })
      const efforts = !cached && config.modelInfoFormat === ModelInfoFormat.ModelsDev && drafts.some(usesGeneratedEfforts)
        ? await modelsDev.efforts(config.modelInfoEndpoint)
        : undefined
      if (efforts) {
        for (const draft of drafts) {
          if (usesGeneratedEfforts(draft)) {
            const modelEfforts = efforts(draft.id, provider.id)
            if (modelEfforts?.length) {
              enrichments[draft.id] = {
                ...enrichments[draft.id],
                variants: modelEfforts.map(id => ({ id, settings: { reasoningEffort: id } })),
              }
            }
          }
        }
      }
      const models = new Map<string, DiscoveredV2Model>(drafts.map(draft => [
        draft.id, mapToDiscoveredV2Model(draft, { ...config, declaredEfforts: efforts?.(draft.id, provider.id) }),
      ]))

      signal?.throwIfAborted()
      if (cacheSupported && !cached) {
        const entry = createDiscoveryCacheEntry(identity, rawModels.filter(isDiscoveredRawModel), enrichments)
        return { models, persist: () => writeDiscoveryCache(storage, cacheKey, entry) }
      }
      return { models }
    }

    const run = (cached: DiscoveryCacheEntry | undefined, signal?: AbortSignal) =>
      discover(cached, signal).catch((error: unknown) => failure(error, false))

    const accept = async (result: ProviderDiscoveryResult) => {
      if (result.failure) options?.onFailure?.(result.failure)
      if (result.models) inventory.set(provider.id, result.models)
      if (result.persist) {
        if (options?.startup) await options.startup.persist(provider.id, result.persist)
        else await result.persist()
      }
    }
    if (fresh) {
      await accept(await run(cached))
      return
    }

    const startup = options?.startup
    if (startup) {
      const owner = startup.signalFor(provider.id)
      if (owner.aborted) return
      const timeoutMs = Math.min(config.timeoutMs, 1_073_741_823)
      const deadline = new AbortController()
      const signal = AbortSignal.any([owner, deadline.signal])
      const pending = new Promise<ProviderDiscoveryResult>((resolve) => {
        const timer = setTimeout(() => deadline.abort(), timeoutMs * 2)
        const finish = (result: ProviderDiscoveryResult) => {
          clearTimeout(timer)
          signal.removeEventListener("abort", abort)
          resolve(result)
        }
        const abort = () => finish({ failure: { providerID: provider.id, url, message: "Discovery request timed out or was cancelled" } })
        signal.addEventListener("abort", abort, { once: true })
        void run(undefined, signal).then(finish)
      })
      if (cached) {
        options?.onProvisionalCache?.(provider.id)
        startup.defer(provider.id, pending)
        await accept(await run(cached))
        return
      }
      const result = await waitForInitialResult(pending, timeoutMs)
      if (owner.aborted) return
      if (result) await accept(result)
      else startup.defer(provider.id, pending)
      return
    }

    const result = await run(undefined)
    if (cached && result.retryable) {
      options?.onProvisionalCache?.(provider.id)
      const fallback = await run(cached)
      // Keep the upstream failure visible even when cached models are usable.
      await accept({
        ...fallback,
        failure: result.failure ?? fallback.failure,
      })
    } else {
      await accept(result)
    }
  }))

  return inventory
}
