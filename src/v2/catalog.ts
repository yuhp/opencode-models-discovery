import { Model, Provider, type Plugin } from "@opencode/plugin"

export interface DiscoveredV2Model {
  readonly id: string
  readonly modelID: string
  readonly name: string
  readonly capabilities: {
    readonly tools: boolean
    readonly input: string[]
    readonly output: string[]
  }
  readonly limit: {
    readonly context: number
    readonly output: number
    readonly input?: number
  }
  readonly variants?: Array<{
    readonly id: string
    readonly settings: Record<string, unknown>
    readonly body?: Record<string, unknown>
    readonly headers?: Record<string, string>
  }>
  readonly compatibility?: Record<string, unknown>
  readonly reasoning?: boolean
  readonly attachment?: boolean
  readonly cost?: unknown
}

export type Inventory = Map<string, Map<string, DiscoveredV2Model>>

export interface ConfiguredProvider {
  readonly id: string
  readonly name?: string
  readonly package: string
  readonly settings: Record<string, unknown>
  readonly apiKey?: string
  readonly integrationID?: string
  readonly identity?: string
  readonly identityToken?: "access" | "id"
  readonly pruneMissing?: boolean
}

type ProviderContext = Pick<Plugin.Context, "provider">

export interface ProviderController {
  readonly transform: (editor: Parameters<Plugin.Context["provider"]["transform"]>[0] extends (editor: infer Draft) => void ? Draft : never) => void
  readonly replaceInventory: (next: Inventory, provisional?: ReadonlySet<string>) => Promise<void>
  readonly status: () => { providers: number; models: number }
  readonly getInventory: () => Inventory
}

function copyInventory(inventory: Inventory): Inventory {
  return new Map([...inventory].map(([providerID, models]) => [providerID, new Map(models)]))
}

export function createProviderController(
  ctx: ProviderContext,
  configured: readonly ConfiguredProvider[],
  integrationID: (providerID: string) => string,
): ProviderController {
  let inventory: Inventory = new Map()
  let provisional: ReadonlySet<string> = new Set()

  const transform: ProviderController["transform"] = (editor) => {
    for (const provider of configured) {
      const providerID = Provider.ID.make(provider.id)
      const isIdentityProvider = typeof provider.identity === "string" && provider.identity.trim().length > 0
      const targetIntegrationID = (provider.settings.integrationID as string | undefined) ?? provider.integrationID ?? integrationID(provider.id)
      const current = editor.get(providerID)
      const authHeaders = !isIdentityProvider && provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : undefined

      if (!current) {
        editor.add({
          info: {
            ...Provider.Info.empty(providerID),
            name: provider.name ?? provider.id,
            package: provider.package,
            headers: authHeaders,
            ...(isIdentityProvider ? {} : { integrationID: targetIntegrationID as never }),
            activation: "enabled",
          },
          models: [],
        })
      } else {
        const needsIntegration = !isIdentityProvider && !current.provider?.integrationID
        const hasExistingAuthHeader = !isIdentityProvider && Boolean(current.provider?.headers?.authorization)
        const needsHeaders = Boolean(authHeaders) || hasExistingAuthHeader
        if (needsIntegration || needsHeaders) {
          editor.update(providerID, (draft) => {
            if (needsIntegration) {
              draft.integrationID = targetIntegrationID as never
            }
            if (authHeaders) {
              draft.headers = {
                ...draft.headers,
                ...authHeaders,
              }
            } else if (draft.headers?.authorization) {
              const nextHeaders = { ...draft.headers }
              delete nextHeaders.authorization
              draft.headers = nextHeaders
            }
          })
        }
      }

      const models = inventory.get(provider.id)
      if (!models) continue
      const source = editor.get(providerID)
      const sourceModels = source ? [...source.models.values()] : []
      // An empty inventory is what a failed first request looks like, so it must never prune.
      // Match on either key: a source model can alias a listed upstream model under its own id.
      const listed = new Set([...models.values()].flatMap((model) => [model.id, model.modelID]))
      const existing = provider.pruneMissing && !provisional.has(provider.id) && models.size > 0
        ? sourceModels.filter((model) => listed.has(String(model.id)) || listed.has(String((model as { modelID?: unknown }).modelID)))
        : sourceModels
      const existingIDs = new Set(existing.map((model) => String(model.id)))
      editor.models.set(providerID, [
        ...existing,
        ...[...models.values()].filter((model) => !existingIDs.has(model.id)).map((model) => Object.assign(
          Model.Info.default(providerID, Model.ID.make(model.modelID) as Model.ID),
          model,
        )),
      ])
    }
  }

  return {
    transform,
    async replaceInventory(next, provisionalProviders) {
      // A reload would replay an identical catalog, and every reload costs the host a full rebuild.
      if (next.size === 0 && inventory.size === 0) return
      inventory = copyInventory(next)
      provisional = new Set(provisionalProviders)
      await ctx.provider.reload()
    },
    status() {
      return {
        providers: inventory.size,
        models: [...inventory.values()].reduce((total, models) => total + models.size, 0),
      }
    },
    getInventory() {
      return copyInventory(inventory)
    },
  }
}
