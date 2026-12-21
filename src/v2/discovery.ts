/* eslint-disable no-console */
import { type ConfiguredProvider, type DiscoveredV2Model, type Inventory } from "./catalog.js"
import { type ProviderDiscoveryOptions } from "./provider-config.js"
import { mapToDiscoveredV2Model, usesGeneratedEfforts } from "../core/model-mapper.js"
import { discoverModelDrafts } from "../core/discovery-pipeline.js"
import { isDiscoveredRawModel } from "../core/model-types.js"
import { prepareModelEnricher, type ModelEnrichmentResult, type ModelEnricher, type ModelEnricherLogger } from "../core/model-enrichment.js"
import { createDiscoveryCacheEntry, discoveryCacheKey, readDiscoveryCache, serializeModelInfoAliases, writeDiscoveryCache, type DiscoveryCacheBackend, type DiscoveryCacheEntry } from "../core/discovery-cache.js"
import { resolveCachedModelInfoEnricher, resolveModelInfoEnricher } from "../core/enricher-resolver.js"
import { isSameOrigin } from "../core/model-info-url.js"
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
  /** Active connection identifier (never a raw token) for scoping discovery caches. */
  readonly connectionID?: string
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

    const configuredIdentity = typeof provider.identity === "string" && provider.identity.trim().length > 0
      ? provider.identity.trim()
      : undefined
    const resolvedApiKey = typeof provider.apiKey === "string" && provider.apiKey.trim().length > 0
      ? provider.apiKey.trim()
      : (!configuredIdentity && typeof provider.settings.apiKey === "string" && provider.settings.apiKey.trim().length > 0
          ? provider.settings.apiKey.trim()
          : undefined)

    if (configuredIdentity && !resolvedApiKey) {
      const message = `Identity "${configuredIdentity}" is not signed in or has no usable token.`
      logger.warn(`Model discovery skipped for provider "${provider.id}": ${message}`, {
        provider: provider.id,
        identity: configuredIdentity,
      })
      options?.onFailure?.({
        providerID: provider.id,
        message,
        isAuthError: true,
      })
      return
    }

    const cacheConfig = config.cache
    const cacheSupported = cacheConfig?.enabled === true && storage !== undefined
    const cacheReadable = cacheSupported && options?.force !== true
    const endpoint = config.endpoint
    const cacheIdentity = {
      providerID: provider.id,
      baseURL,
      endpoint,
      modelInfoFormat: config.modelInfoFormat,
      modelInfoEndpoint: config.modelInfoEndpoint,
      modelInfoAliases: serializeModelInfoAliases(config.modelInfoAliases),
      ...(configuredIdentity ? { authIdentity: configuredIdentity } : {}),
      ...(provider.connectionID ? { connectionID: provider.connectionID } : {}),
    }
    let cached: DiscoveryCacheEntry | undefined
    if (cacheReadable) {
      cached = await readDiscoveryCache(
        storage,
        discoveryCacheKey("opencode.models-discovery.v2", provider.id),
        cacheIdentity,
        cacheConfig.ttlSeconds,
      )
    }

    const url = new URL(config.endpoint, new URL(baseURL).origin).toString()
    const headers = new Headers({ accept: "application/json" })
    if (resolvedApiKey && isSameOrigin(baseURL, url)) {
      headers.set("authorization", `Bearer ${resolvedApiKey}`)
    }

    try {
      let rawModels: readonly unknown[]
      let enricher: ModelEnricher | undefined
      if (cached) {
        rawModels = cached.rawModels
        enricher = resolveCachedModelInfoEnricher(config.modelInfoFormat, cached.enrichments)
      } else {
        const modelInfoLogger: ModelEnricherLogger = {
          warn: (message, context) => logger.warn(message, context),
          info: (message, context) => logger.info?.(message, context),
        }
        const [modelsResponse, resolvedEnricher] = await Promise.all([
          fetcher(url, {
            headers,
            signal: AbortSignal.timeout(config.timeoutMs),
          }),
          resolveModelInfoEnricher({
            baseURL,
            apiKey: resolvedApiKey,
            providerName: provider.id,
            modelsDevData: modelsDev.models,
            fetcher,
            logger: modelInfoLogger,
          }, {
            format: config.modelInfoFormat,
            endpoint: config.modelInfoEndpoint,
            filterNonChat: config.filterNonChat,
            timeoutMs: config.timeoutMs,
          }),
        ])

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
          options?.onFailure?.({
            providerID: provider.id,
            url,
            status: modelsResponse.status,
            statusText: modelsResponse.statusText,
            message,
            isAuthError,
          })
          return
        }

        const payload = await modelsResponse.json() as { data?: unknown; models?: unknown }
        if (!Array.isArray(payload?.data)) {
          logger.warn(`Model discovery returned invalid payload for provider "${provider.id}": expected array in "data" property`, {
            provider: provider.id,
            url,
            payloadType: typeof payload,
            keys: payload && typeof payload === "object" && !Array.isArray(payload) ? Object.keys(payload) : undefined,
          })
          options?.onFailure?.({
            providerID: provider.id,
            url,
            message: 'Invalid response payload: expected array in "data" property',
          })
          return
        }
        rawModels = payload.data
        enricher = resolvedEnricher
        await prepareModelEnricher(
          enricher,
          rawModels.filter(isDiscoveredRawModel).map((model) => model.id),
          { discoveryPayload: payload },
        )
      }

        const enrichments: Record<string, ModelEnrichmentResult> = {}
        const recordingEnricher = enricher
          ? { enrich(model: Parameters<ModelEnricher['enrich']>[0], context: Parameters<ModelEnricher['enrich']>[1]) {
              const result = enricher!.enrich(model, context)
              if (!cached) enrichments[model.id] = result
              return result
            } } satisfies ModelEnricher
          : undefined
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
        if (!cached && efforts) {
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
          draft.id, mapToDiscoveredV2Model(draft, {
            ...config,
            declaredEfforts: efforts?.(draft.id, provider.id),
          }),
        ]))

        inventory.set(provider.id, models)
        if (cacheSupported && !cached) {
          await writeDiscoveryCache(storage, discoveryCacheKey("opencode.models-discovery.v2", provider.id), createDiscoveryCacheEntry(
              cacheIdentity,
              rawModels.filter((model): model is Record<string, unknown> =>
                !!model && typeof model === "object" && !Array.isArray(model) && typeof (model as Record<string, unknown>).id === "string"
              ), enrichments))
        }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.warn(`Model discovery error for provider "${provider.id}"`, {
        provider: provider.id,
        url,
        error: errorMessage,
      })
      options?.onFailure?.({
        providerID: provider.id,
        url,
        message: errorMessage,
      })
      // Network and parsing failures are non-fatal; existing discovered models remain untouched.
    }
  }))

  return inventory
}
