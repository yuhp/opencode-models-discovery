export interface ConnectionStatus {
  readonly status?: string
  readonly message?: string
  readonly url?: string
}

export interface ActiveConnection {
  readonly type?: string
  readonly id?: string
  readonly name?: string
  readonly method?: string
  readonly status?: ConnectionStatus
  readonly experimental?: {
    readonly identity?: string
  }
  readonly [key: string]: unknown
}

export interface ResolvedCredentialValue {
  readonly type?: string
  readonly key?: string
  readonly access?: string
  readonly metadata?: Record<string, unknown>
  readonly [key: string]: unknown
}

export interface CredentialResolutionIntegration<TConn = any> {
  readonly connection?: {
    readonly active?: (integrationID: string) => Promise<TConn | undefined>
    readonly resolve?: (connection: TConn) => Promise<ResolvedCredentialValue | undefined>
  }
}

export interface CredentialResolutionContext<TConn = any> {
  readonly integration?: CredentialResolutionIntegration<TConn>
}

export interface ProviderForCredentialResolution {
  readonly id: string
  readonly settings: Record<string, unknown>
  readonly apiKey?: string
  readonly integrationID?: string
  readonly identity?: string
  readonly identityToken?: "access" | "id"
}

export interface ResolvedProviderCredential {
  readonly token: string
  /** True for short-lived/refreshable tokens (OAuth/OIDC) that must not be baked into static provider headers. */
  readonly dynamic: boolean
  /** Stable connection identifier (never a raw token) used to scope discovery caches per signed-in account. */
  readonly connectionID?: string
}

function isUsableConnection(connection: ActiveConnection): boolean {
  const problem = connection.status?.status
  return !(typeof problem === "string" && problem.trim().length > 0)
}

function extractOAuthToken(
  credential: ResolvedCredentialValue,
  identityToken?: "access" | "id",
): string | undefined {
  const metadata = credential.metadata && typeof credential.metadata === "object" && !Array.isArray(credential.metadata)
    ? credential.metadata
    : undefined
  if (metadata?.rejected === true) {
    return undefined
  }
  const mode = identityToken ?? (metadata?.token === "id" ? "id" : "access")
  if (mode === "id") {
    return typeof metadata?.idToken === "string" && metadata.idToken.trim().length > 0
      ? metadata.idToken.trim()
      : undefined
  }
  return typeof credential.access === "string" && credential.access.trim().length > 0
    ? credential.access.trim()
    : undefined
}

function connectionIdentifier(connection: ActiveConnection): string | undefined {
  if (typeof connection.id === "string" && connection.id.trim().length > 0) {
    return connection.id.trim()
  }
  if (connection.type === "env" && typeof connection.name === "string" && connection.name.trim().length > 0) {
    return `env:${connection.name.trim()}`
  }
  return undefined
}

export async function resolveProviderCredentialDetails(
  ctx: CredentialResolutionContext,
  provider: ProviderForCredentialResolution,
  defaultIntegrationID?: (id: string) => string,
): Promise<ResolvedProviderCredential | undefined> {
  const integration = ctx.integration
  const configuredIdentity = typeof provider.identity === "string" && provider.identity.trim().length > 0
    ? provider.identity.trim()
    : undefined

  // Identity-backed providers give the named identity exclusive precedence: never fall back
  // to explicit settings.apiKey, legacy saved API keys, or environment variables.
  if (configuredIdentity) {
    if (!integration?.connection?.active || !integration?.connection?.resolve) {
      return undefined
    }

    const candidates: string[] = []
    const pushCandidate = (candidate: string | undefined) => {
      if (typeof candidate === "string" && candidate.trim().length > 0 && !candidates.includes(candidate.trim())) {
        candidates.push(candidate.trim())
      }
    }
    // Check provider.integrationID / provider.id before identity:<name>: in OpenCode V2,
    // ConfigIdentityPlugin registers Identity.signIn (including its issuer/client_id/rejected
    // status() check) on provider.id, whereas identity:<name> has no Integration.Service entry
    // and returns the raw stored credential without projecting needs_auth status.
    const identityNamespace = `identity:${configuredIdentity}`
    pushCandidate(provider.integrationID)
    pushCandidate(provider.id)
    pushCandidate(identityNamespace)

    const rejectedConnectionIDs = new Set<string>()
    let sawUnidentifiedInvalidOAuth = false

    for (const id of candidates) {
      try {
        if (id === identityNamespace && sawUnidentifiedInvalidOAuth) {
          continue
        }
        const connection = await integration.connection.active(id)
        if (!connection) continue
        if (connection.type === "env") continue
        if (connection.type === "credential" && typeof connection.method === "string" && connection.method !== "oauth") {
          continue
        }

        const connID = connectionIdentifier(connection)
        if (connID && rejectedConnectionIDs.has(connID)) {
          continue
        }
        if (!isUsableConnection(connection)) {
          if (connID) {
            rejectedConnectionIDs.add(connID)
          } else {
            sawUnidentifiedInvalidOAuth = true
          }
          continue
        }

        const credential = await integration.connection.resolve(connection)
        if (credential?.type !== "oauth") continue
        const token = extractOAuthToken(credential, provider.identityToken)
        if (token) {
          return {
            token,
            dynamic: true,
            connectionID: connID,
          }
        }
      } catch {
        // Failure resolving a specific connection candidate is non-fatal
      }
    }

    return undefined
  }

  // 1. Explicit provider.settings.apiKey takes highest priority
  if (typeof provider.settings.apiKey === "string" && provider.settings.apiKey.trim().length > 0) {
    return { token: provider.settings.apiKey.trim(), dynamic: false }
  }

  // 2. Pre-resolved provider.apiKey (if already provided)
  if (typeof provider.apiKey === "string" && provider.apiKey.trim().length > 0) {
    return { token: provider.apiKey.trim(), dynamic: false }
  }

  if (!integration?.connection?.active || !integration?.connection?.resolve) {
    return undefined
  }

  // Candidate integration IDs to check in order
  const candidates: string[] = []
  const pushCandidate = (candidate: string | undefined) => {
    if (typeof candidate === "string" && candidate.trim().length > 0 && !candidates.includes(candidate.trim())) {
      candidates.push(candidate.trim())
    }
  }
  if (typeof provider.settings.integrationID === "string") {
    pushCandidate(provider.settings.integrationID)
  }
  pushCandidate(provider.integrationID)
  if (defaultIntegrationID) {
    pushCandidate(defaultIntegrationID(provider.id))
  }
  pushCandidate(provider.id)

  for (const id of candidates) {
    try {
      const connection = await integration.connection.active(id)
      if (!connection || !isUsableConnection(connection)) continue

      if (connection.type === "env" && typeof connection.name === "string") {
        const envVal = process.env[connection.name]
        if (typeof envVal === "string" && envVal.trim().length > 0) {
          return {
            token: envVal.trim(),
            dynamic: false,
            connectionID: connectionIdentifier(connection),
          }
        }
      }

      const credential = await integration.connection.resolve(connection)
      if (credential?.type === "key" && typeof credential.key === "string" && credential.key.trim().length > 0) {
        return {
          token: credential.key.trim(),
          dynamic: false,
          connectionID: connectionIdentifier(connection),
        }
      }
      if (credential?.type === "oauth") {
        const token = extractOAuthToken(credential, provider.identityToken)
        if (token) {
          return {
            token,
            dynamic: true,
            connectionID: connectionIdentifier(connection),
          }
        }
      }
    } catch {
      // Failure resolving a specific connection candidate is non-fatal
    }
  }

  return undefined
}

export async function resolveProviderCredential(
  ctx: CredentialResolutionContext,
  provider: ProviderForCredentialResolution,
  defaultIntegrationID?: (id: string) => string,
): Promise<string | undefined> {
  return (await resolveProviderCredentialDetails(ctx, provider, defaultIntegrationID))?.token
}
