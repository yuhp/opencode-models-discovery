import { ModelInfoFormat } from "../types/plugin-config.js"

export const DEFAULT_V2_CACHE_TTL_SECONDS = 3_600
export const DEFAULT_V2_STALE_TTL_SECONDS = 86_400

export interface ModelFieldFilter {
  readonly field: string
  readonly equals?: string | number | boolean | null
  readonly match?: string
}

export interface ProviderDiscoveryOptions {
  readonly enabled: boolean
  readonly endpoint: string
  readonly timeoutMs: number
  readonly includeRegex: RegExp[]
  readonly excludeRegex: RegExp[]
  readonly includeBy: ModelFieldFilter[]
  readonly excludeBy: ModelFieldFilter[]
  readonly smartModelName: boolean
  readonly modelInfoFormat?: ModelInfoFormat
  readonly modelInfoEndpoint?: string
  /** Provider model id → models.dev catalog key; consulted by models.dev-backed formats. */
  readonly modelInfoAliases?: Readonly<Record<string, string>>
  readonly filterNonChat: boolean
  readonly pruneMissing: boolean
  /** OIDC token type to read from an OAuth credential (`access` by default, or `id` for `metadata.idToken`). */
  readonly identityToken?: "access" | "id"
  readonly cache?: {
    readonly enabled: boolean
    readonly ttlSeconds: number
    readonly staleTtlSeconds: number
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function regexes(value: unknown): RegExp[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((pattern) => {
    if (typeof pattern !== "string") return []
    try {
      return [new RegExp(pattern)]
    } catch {
      return []
    }
  })
}

function filters(value: unknown): ModelFieldFilter[] {
  if (!Array.isArray(value)) return []
  const result: ModelFieldFilter[] = []
  for (const filter of value) {
    const entry = object(filter)
    if (!entry || typeof entry.field !== "string") continue
    if (typeof entry.match === "string") {
      try {
        new RegExp(entry.match)
        result.push({ field: entry.field, match: entry.match })
      } catch {
        continue
      }
      continue
    }
    if (entry.equals === null || ["string", "number", "boolean"].includes(typeof entry.equals)) {
      result.push({ field: entry.field, equals: entry.equals as ModelFieldFilter["equals"] })
    }
  }
  return result
}

function isModelInfoFormat(value: unknown): value is ModelInfoFormat {
  return Object.values(ModelInfoFormat).includes(value as ModelInfoFormat)
}

function modelInfoAliases(value: unknown): Readonly<Record<string, string>> | undefined {
  const record = object(value)
  if (!record) return undefined
  const entries = Object.entries(record).flatMap(([modelId, target]) =>
    modelId.length > 0 && typeof target === "string" && target.trim().length > 0
      ? [[modelId, target.trim()] as const]
      : [])
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

export function parseProviderDiscoveryOptions(raw: unknown): ProviderDiscoveryOptions | undefined {
  const value = object(raw)
  if (!value) return undefined
  if (value.enabled !== true) return undefined

  const models = object(value.models)
  const endpoint = typeof value.endpoint === "string" && value.endpoint.startsWith("/") ? value.endpoint : "/v1/models"
  const timeoutMs = typeof value.timeoutMs === "number" && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0
    ? Math.max(1_000, Math.floor(value.timeoutMs))
    : 5_000

  const modelInfoFormat = isModelInfoFormat(value.modelInfoFormat) ? value.modelInfoFormat : undefined
  const modelInfoEndpoint = typeof value.modelInfoEndpoint === "string" && value.modelInfoEndpoint.trim().length > 0
    ? value.modelInfoEndpoint.trim()
    : undefined
  const aliases = modelInfoAliases(value.modelInfoAliases)

  // Default filterNonChat to true when LiteLLM or ModelsDev is active, matching V1 behavior
  const filterNonChat = typeof value.filterNonChat === "boolean" ? value.filterNonChat : true
  const cacheValue = object(value.cache)
  const cache = cacheValue?.enabled === true
    ? {
        enabled: true,
        ttlSeconds: typeof cacheValue.ttlSeconds === "number" && Number.isFinite(cacheValue.ttlSeconds) && cacheValue.ttlSeconds >= 0
          ? cacheValue.ttlSeconds
          : DEFAULT_V2_CACHE_TTL_SECONDS,
        staleTtlSeconds: typeof cacheValue.staleTtlSeconds === "number" && Number.isFinite(cacheValue.staleTtlSeconds) && cacheValue.staleTtlSeconds >= 0
          ? cacheValue.staleTtlSeconds
          : DEFAULT_V2_STALE_TTL_SECONDS,
      }
    : undefined

  const identityToken = value.identityToken === "id" || value.identityToken === "access"
    ? value.identityToken
    : undefined

  return {
    enabled: true,
    endpoint,
    timeoutMs,
    includeRegex: regexes(models?.includeRegex),
    excludeRegex: regexes(models?.excludeRegex),
    includeBy: filters(models?.includeBy),
    excludeBy: filters(models?.excludeBy),
    smartModelName: value.smartModelName === true,
    modelInfoFormat,
    modelInfoEndpoint,
    modelInfoAliases: aliases,
    filterNonChat,
    pruneMissing: value.pruneMissing === true,
    ...(identityToken ? { identityToken } : {}),
    cache,
  }
}
