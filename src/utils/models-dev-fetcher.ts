import { indexEfforts, matchModelsDevEfforts } from './models-dev-efforts.js'

export interface ModelsDevModel {
  id: string
  name?: string
  attachment?: boolean
  reasoning?: boolean
  tool_call?: boolean
  structured_output?: boolean
  temperature?: boolean
  modalities?: {
    input?: string[]
    output?: string[]
  }
  limit?: {
    context?: number
    input?: number
    output?: number
  }
}

export const DEFAULT_MODELS_DEV_URL = 'https://models.dev/models.json'
const PROVIDER_CATALOG_URL = 'https://models.dev/api.json'
// Trailing `:tag` (Ollama `:latest`, `:1.5b`, `:7b-instruct-v0.3-q4_0`, gateway `:free`).
const MODEL_TAG_SUFFIX = /:[a-zA-Z0-9_.-]+$/
const PREFIX_MATCH_MIN_SCORE = 70
const PREFIX_MATCH_MIN_SHARED_PARTS = 2

interface ModelsDevCatalog {
  models: Map<string, ModelsDevModel>
  efforts: ReturnType<typeof indexEfforts>
}

const modelsDevCaches = new Map<string, ModelsDevCatalog>()

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toModelId(providerId: string | undefined, modelId: string): string {
  return providerId ? `${providerId}/${modelId}` : modelId
}

function addModel(cache: Map<string, ModelsDevModel>, providerId: string | undefined, rawModel: Record<string, any>, fallbackModelId?: string): void {
  const rawId = typeof rawModel.id === 'string' && rawModel.id.length > 0 ? rawModel.id : fallbackModelId
  if (!rawId) {
    return
  }

  const id = rawId.includes('/') ? rawId : toModelId(providerId, rawId)
  cache.set(id, {
    id,
    name: typeof rawModel.name === 'string' ? rawModel.name : undefined,
    attachment: typeof rawModel.attachment === 'boolean' ? rawModel.attachment : undefined,
    reasoning: typeof rawModel.reasoning === 'boolean' ? rawModel.reasoning : undefined,
    tool_call: typeof rawModel.tool_call === 'boolean' ? rawModel.tool_call : undefined,
    structured_output: typeof rawModel.structured_output === 'boolean' ? rawModel.structured_output : undefined,
    temperature: typeof rawModel.temperature === 'boolean' ? rawModel.temperature : undefined,
    modalities: isObject(rawModel.modalities) ? {
      input: Array.isArray(rawModel.modalities.input) ? rawModel.modalities.input.filter((item: unknown): item is string => typeof item === 'string') : undefined,
      output: Array.isArray(rawModel.modalities.output) ? rawModel.modalities.output.filter((item: unknown): item is string => typeof item === 'string') : undefined,
    } : undefined,
    limit: isObject(rawModel.limit) ? {
      context: typeof rawModel.limit.context === 'number' ? rawModel.limit.context : undefined,
      input: typeof rawModel.limit.input === 'number' ? rawModel.limit.input : undefined,
      output: typeof rawModel.limit.output === 'number' ? rawModel.limit.output : undefined,
    } : undefined,
  })
}

function parseModelsDevData(data: unknown): Map<string, ModelsDevModel> {
  const cache = new Map<string, ModelsDevModel>()

  if (!isObject(data)) {
    return cache
  }

  for (const [key, value] of Object.entries(data)) {
    if (!isObject(value)) {
      continue
    }

    if (isObject(value.models)) {
      for (const [modelId, model] of Object.entries(value.models)) {
        if (isObject(model)) {
          addModel(cache, key, model, modelId)
        }
      }
      continue
    }

    addModel(cache, undefined, value, key)
  }

  return cache
}

async function fetchModelsDevCatalog(url: string): Promise<ModelsDevCatalog | undefined> {
  const cached = modelsDevCaches.get(url)
  if (cached) return cached

  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(3000),
    })

    if (!response.ok) return
    const data: unknown = await response.json()
    const layout = url === DEFAULT_MODELS_DEV_URL ? 'flat' : url === PROVIDER_CATALOG_URL ? 'providers' : 'mirror'
    const catalog = { models: parseModelsDevData(data), efforts: indexEfforts(data, layout) }
    // Public catalogs must contain a route in their advertised layout to be cached.
    if (catalog.efforts || (layout === 'mirror' && catalog.models.size)) modelsDevCaches.set(url, catalog)
    return catalog
  } catch {
    return undefined
  }
}

export async function fetchModelsDevData(url = DEFAULT_MODELS_DEV_URL): Promise<Map<string, ModelsDevModel>> {
  return (await fetchModelsDevCatalog(url))?.models ?? new Map()
}

/** Share each reference response within a V2 refresh, including an unavailable source. */
export function createModelsDevReader() {
  const requests = new Map<string, Promise<ModelsDevCatalog | undefined>>()
  function read(url: string) {
    const existing = requests.get(url)
    if (existing) return existing
    const request = fetchModelsDevCatalog(url)
    requests.set(url, request)
    return request
  }
  return {
    async models(url = DEFAULT_MODELS_DEV_URL) {
      return (await read(url))?.models ?? new Map<string, ModelsDevModel>()
    },
    async efforts(url = DEFAULT_MODELS_DEV_URL) {
      const [primary, supplement] = await Promise.all([
        read(url), url === DEFAULT_MODELS_DEV_URL ? read(PROVIDER_CATALOG_URL) : undefined,
      ])
      return matchModelsDevEfforts(primary?.efforts, supplement?.efforts)
    },
  }
}

function splitModelId(modelId: string): { provider?: string; model: string } {
  const parts = modelId.split('/')
  if (parts.length <= 1) {
    return { model: modelId }
  }

  return {
    provider: parts[0].toLowerCase(),
    model: parts.slice(1).join('/'),
  }
}

function calculatePrefixScore(modelA: string, modelB: string): number {
  const partsA = modelA.split('-')
  const partsB = modelB.split('-')
  const shorter = partsA.length <= partsB.length ? partsA : partsB
  const longer = partsA.length <= partsB.length ? partsB : partsA

  for (let i = 0; i < shorter.length; i++) {
    if (shorter[i] !== longer[i]) {
      return 0
    }
  }

  if (shorter.length < PREFIX_MATCH_MIN_SHARED_PARTS) {
    return 0
  }

  return Math.max(0, 100 - ((longer.length - shorter.length) * 10))
}

/**
 * Resolves the models.dev catalog key a discovered model id should be looked up
 * under, following the user's `modelInfoAliases` map when one applies.
 *
 * Aliases are matched exactly against the discovered id, then against the id
 * with any `:tag` suffix removed (Ollama-style tags). Returns `undefined` when
 * no alias applies, in which case the caller should look up the original id.
 */
export function resolveModelInfoAlias(
  modelId: string,
  aliases?: Readonly<Record<string, string>>,
): string | undefined {
  if (!aliases) return undefined
  const direct = Object.prototype.hasOwnProperty.call(aliases, modelId) ? aliases[modelId] : undefined
  if (typeof direct === 'string' && direct.length > 0) return direct
  const stripped = modelId.replace(MODEL_TAG_SUFFIX, '')
  if (stripped !== modelId && Object.prototype.hasOwnProperty.call(aliases, stripped)) {
    const tagged = aliases[stripped]
    if (typeof tagged === 'string' && tagged.length > 0) return tagged
  }
  return undefined
}

export function lookupModelsDevData(
  modelId: string,
  cache: Map<string, ModelsDevModel>,
  aliases?: Readonly<Record<string, string>>,
): ModelsDevModel | undefined {
  // An explicit alias replaces the lookup. When the aliased key is absent from
  // the catalog the model stays unenriched rather than falling back to matching
  // the original id, which could silently pick a different model.
  const lookupId = resolveModelInfoAlias(modelId, aliases) ?? modelId
  let cleanId = lookupId.replace(MODEL_TAG_SUFFIX, '')
  const parts = cleanId.split('/')
  if (parts.length > 2) {
    cleanId = parts.slice(-2).join('/')
  }

  const exactMatch = cache.get(cleanId) ?? cache.get(cleanId.toLowerCase())
  if (exactMatch) return exactMatch

  const requestedModelLower = splitModelId(cleanId).model.toLowerCase()
  const allCandidates: Array<[string, ModelsDevModel]> = []

  for (const [key, value] of cache.entries()) {
    const candidate = splitModelId(key)
    const candidateModelLower = candidate.model.toLowerCase()
    allCandidates.push([candidateModelLower, value])
  }

  const exactModelMatches = allCandidates.filter(([candidateModel]) => candidateModel === requestedModelLower)
  if (exactModelMatches.length === 1) return exactModelMatches[0]?.[1]
  if (exactModelMatches.length > 1) return undefined

  let bestMatch: ModelsDevModel | undefined
  let bestScore = 0
  let bestScoreMatches = 0

  for (const [candidateModel, value] of allCandidates) {
    const score = calculatePrefixScore(requestedModelLower, candidateModel)
    if (score >= PREFIX_MATCH_MIN_SCORE && score > bestScore) {
      bestScore = score
      bestMatch = value
      bestScoreMatches = 1
    } else if (score >= PREFIX_MATCH_MIN_SCORE && score === bestScore) {
      bestScoreMatches++
    }
  }

  return bestScoreMatches === 1 ? bestMatch : undefined
}

export const modelsDevTestUtils = {
  parseModelsDevData,
  resetCache(): void {
    modelsDevCaches.clear()
  },
}
