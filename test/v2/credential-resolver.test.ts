import { describe, expect, it, vi } from "vitest"
import {
  resolveProviderCredential,
  resolveProviderCredentialDetails,
  type CredentialResolutionContext,
} from "../../src/v2/credential-resolver.js"

describe("resolveProviderCredential", () => {
  it("prefers explicit settings.apiKey when provided", async () => {
    const ctx: CredentialResolutionContext = {
      integration: {
        connection: {
          active: vi.fn().mockResolvedValue({ id: "conn-1" }),
          resolve: vi.fn().mockResolvedValue({ type: "key", key: "integration-key" }),
        },
      },
    }

    const key = await resolveProviderCredential(ctx, {
      id: "my-provider",
      settings: { apiKey: "example-explicit-key" },
    })

    expect(key).toBe("example-explicit-key")
    expect(ctx.integration?.connection?.active).not.toHaveBeenCalled()
  })

  it("resolves key-type credential from active integration connection", async () => {
    const active = vi.fn().mockImplementation(async (id: string) => {
      if (id === "opencode.models-discovery.my-provider") {
        return { type: "credential", id: "conn-1" }
      }
      return undefined
    })
    const resolve = vi.fn().mockResolvedValue({ type: "key", key: "sk-integration-secret" })

    const ctx: CredentialResolutionContext = {
      integration: { connection: { active, resolve } },
    }

    const key = await resolveProviderCredential(
      ctx,
      { id: "my-provider", settings: {} },
      (id) => `opencode.models-discovery.${id}`,
    )

    expect(key).toBe("sk-integration-secret")
    expect(active).toHaveBeenCalledWith("opencode.models-discovery.my-provider")
    expect(resolve).toHaveBeenCalledWith({ type: "credential", id: "conn-1" })
  })

  it("resolves oauth-type credential using access token", async () => {
    const active = vi.fn().mockResolvedValue({ type: "credential", id: "conn-oauth" })
    const resolve = vi.fn().mockResolvedValue({ type: "oauth", access: "gho_token123", refresh: "ghr_refresh" })

    const ctx: CredentialResolutionContext = {
      integration: { connection: { active, resolve } },
    }

    const key = await resolveProviderCredential(ctx, {
      id: "github-copilot",
      settings: {},
    })

    expect(key).toBe("gho_token123")
  })

  it("resolves env-type connection from process.env", async () => {
    process.env["TEST_RESOLVER_API_KEY"] = "sk-from-env"

    const active = vi.fn().mockResolvedValue({ type: "env", name: "TEST_RESOLVER_API_KEY" })
    const resolve = vi.fn()

    const ctx: CredentialResolutionContext = {
      integration: { connection: { active, resolve } },
    }

    const key = await resolveProviderCredential(ctx, {
      id: "env-provider",
      settings: {},
    })

    expect(key).toBe("sk-from-env")
    expect(resolve).not.toHaveBeenCalled()

    delete process.env["TEST_RESOLVER_API_KEY"]
  })

  it("honors settings.integrationID override", async () => {
    const active = vi.fn().mockImplementation(async (id: string) => {
      if (id === "custom-integration-id") {
        return { type: "credential", id: "conn-custom" }
      }
      return undefined
    })
    const resolve = vi.fn().mockResolvedValue({ type: "key", key: "custom-secret" })

    const ctx: CredentialResolutionContext = {
      integration: { connection: { active, resolve } },
    }

    const key = await resolveProviderCredential(ctx, {
      id: "provider-x",
      settings: { integrationID: "custom-integration-id" },
    })

    expect(key).toBe("custom-secret")
    expect(active).toHaveBeenCalledWith("custom-integration-id")
  })

  it("returns undefined when connection or resolution fails", async () => {
    const active = vi.fn().mockRejectedValue(new Error("Connection lookup failed"))
    const resolve = vi.fn()

    const ctx: CredentialResolutionContext = {
      integration: { connection: { active, resolve } },
    }

    const key = await resolveProviderCredential(ctx, {
      id: "failing-provider",
      settings: {},
    })

    expect(key).toBeUndefined()
  })

  it("returns undefined when no integration context exists", async () => {
    const key = await resolveProviderCredential({}, {
      id: "plain-provider",
      settings: {},
    })

    expect(key).toBeUndefined()
  })

  it("marks oauth credentials as dynamic and key credentials as static", async () => {
    const oauthCtx: CredentialResolutionContext = {
      integration: {
        connection: {
          active: vi.fn().mockResolvedValue({ type: "credential", id: "conn-oauth", method: "oauth" }),
          resolve: vi.fn().mockResolvedValue({ type: "oauth", access: "oidc-access-token" }),
        },
      },
    }
    const keyCtx: CredentialResolutionContext = {
      integration: {
        connection: {
          active: vi.fn().mockResolvedValue({ type: "credential", id: "conn-key", method: "key" }),
          resolve: vi.fn().mockResolvedValue({ type: "key", key: "sk-static" }),
        },
      },
    }

    expect(await resolveProviderCredentialDetails(oauthCtx, { id: "sso-gateway", settings: {} })).toEqual({
      token: "oidc-access-token",
      dynamic: true,
      connectionID: "conn-oauth",
    })
    expect(await resolveProviderCredentialDetails(keyCtx, { id: "key-gateway", settings: {} })).toEqual({
      token: "sk-static",
      dynamic: false,
      connectionID: "conn-key",
    })
  })

  it("selects metadata.idToken vs access according to identityToken mode", async () => {
    const ctx: CredentialResolutionContext = {
      integration: {
        connection: {
          active: vi.fn().mockResolvedValue({ type: "credential", id: "conn-oidc", method: "oauth" }),
          resolve: vi.fn().mockResolvedValue({
            type: "oauth",
            access: "oidc-access-token",
            metadata: { idToken: "oidc-id-token" },
          }),
        },
      },
    }

    expect(await resolveProviderCredentialDetails(ctx, {
      id: "gateway-sso",
      identity: "company-okta",
      identityToken: "access",
      settings: {},
    })).toEqual({ token: "oidc-access-token", dynamic: true, connectionID: "conn-oidc" })

    expect(await resolveProviderCredentialDetails(ctx, {
      id: "gateway-sso",
      identity: "company-okta",
      identityToken: "id",
      settings: {},
    })).toEqual({ token: "oidc-id-token", dynamic: true, connectionID: "conn-oidc" })

    const missingIdTokenCtx: CredentialResolutionContext = {
      integration: {
        connection: {
          active: vi.fn().mockResolvedValue({ type: "credential", id: "conn-oidc", method: "oauth" }),
          resolve: vi.fn().mockResolvedValue({ type: "oauth", access: "oidc-access-token", metadata: {} }),
        },
      },
    }
    expect(await resolveProviderCredentialDetails(missingIdTokenCtx, {
      id: "gateway-sso",
      identity: "company-okta",
      identityToken: "id",
      settings: {},
    })).toBeUndefined()
  })

  it("gives identity exclusive precedence over settings.apiKey, saved keys, env vars, and needs_auth connections", async () => {
    // 1. Identity alongside settings.apiKey must ignore settings.apiKey
    const activeOAuth = vi.fn().mockResolvedValue({ type: "credential", id: "conn-okta", method: "oauth" })
    const resolveOAuth = vi.fn().mockResolvedValue({ type: "oauth", access: "okta-token" })
    expect(await resolveProviderCredentialDetails(
      { integration: { connection: { active: activeOAuth, resolve: resolveOAuth } } },
      { id: "gateway-sso", identity: "company-okta", settings: { apiKey: "sk-explicit-should-be-ignored" } },
    )).toEqual({ token: "okta-token", dynamic: true, connectionID: "conn-okta" })

    // 2. Signed out of SSO with an old saved key connection must NOT fall back to the saved key
    const activeKey = vi.fn().mockResolvedValue({ type: "credential", id: "conn-old-key", method: "key" })
    const resolveKey = vi.fn().mockResolvedValue({ type: "key", key: "sk-old-saved-key" })
    expect(await resolveProviderCredentialDetails(
      { integration: { connection: { active: activeKey, resolve: resolveKey } } },
      { id: "gateway-sso", identity: "company-okta", settings: { apiKey: "sk-explicit" } },
    )).toBeUndefined()
    expect(resolveKey).not.toHaveBeenCalled()

    // 3. Connection marked needs_auth must be rejected
    const activeNeedsAuth = vi.fn().mockResolvedValue({
      type: "credential",
      id: "conn-expired",
      method: "oauth",
      status: { status: "needs_auth", message: "Sign in again" },
    })
    const resolveNeedsAuth = vi.fn().mockResolvedValue({ type: "oauth", access: "stale-token" })
    expect(await resolveProviderCredentialDetails(
      { integration: { connection: { active: activeNeedsAuth, resolve: resolveNeedsAuth } } },
      { id: "gateway-sso", identity: "company-okta", settings: {} },
    )).toBeUndefined()
    expect(resolveNeedsAuth).not.toHaveBeenCalled()
  })

  it("checks provider.integrationID before provider.id", async () => {
    const active = vi.fn().mockImplementation(async (id: string) => {
      if (id === "provider-level-integration") {
        return { type: "credential", id: "conn-provider-integration", method: "key" }
      }
      return undefined
    })
    const resolve = vi.fn().mockResolvedValue({ type: "key", key: "provider-integration-key" })

    const resolved = await resolveProviderCredentialDetails(
      { integration: { connection: { active, resolve } } },
      { id: "gateway", integrationID: "provider-level-integration", settings: {} },
    )

    expect(resolved).toEqual({
      token: "provider-integration-key",
      dynamic: false,
      connectionID: "conn-provider-integration",
    })
    expect(active).toHaveBeenCalledWith("provider-level-integration")
  })

  it("falls back to identity:<id> when provider.id has no active connection", async () => {
    const active = vi.fn().mockImplementation(async (id: string) => {
      if (id === "identity:company-okta") {
        return { type: "credential", id: "conn-identity", method: "oauth" }
      }
      return undefined
    })
    const resolve = vi.fn().mockResolvedValue({ type: "oauth", access: "okta-jwt" })

    const resolved = await resolveProviderCredentialDetails(
      { integration: { connection: { active, resolve } } },
      { id: "gateway-sso", identity: "company-okta", settings: {} },
    )

    expect(resolved).toEqual({ token: "okta-jwt", dynamic: true, connectionID: "conn-identity" })
    expect(active.mock.calls.map(([id]) => id)).toEqual(["gateway-sso", "identity:company-okta"])
  })

  it("checks provider.id before identity:<id> so needs_auth status is not bypassed by raw identity:<id> lookup", async () => {
    const active = vi.fn().mockImplementation(async (id: string) => {
      if (id === "gateway-sso") {
        return {
          type: "credential",
          id: "cred-okta",
          method: "oauth",
          status: { status: "needs_auth", message: "Issuer or client changed; sign in again" },
        }
      }
      // Real OpenCode v2.6.6 has no Integration.Service entry for identity:<name>,
      // so querying it directly returns the stored credential without running status().
      if (id === "identity:company-okta") {
        return { type: "credential", id: "cred-okta", method: "oauth" }
      }
      return undefined
    })
    const resolve = vi.fn().mockResolvedValue({
      type: "oauth",
      access: "stale-access",
      metadata: { idToken: "stale-id-token" },
    })

    const resolved = await resolveProviderCredentialDetails(
      { integration: { connection: { active, resolve } } },
      { id: "gateway-sso", identity: "company-okta", identityToken: "id", settings: {} },
    )

    expect(resolved).toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it("rejects invalidated OIDC credentials marked metadata.rejected even when metadata.idToken is preserved", async () => {
    const active = vi.fn().mockResolvedValue({ type: "credential", id: "cred-invalidated", method: "oauth" })
    // Identity.invalidated() clears access/refresh and sets metadata.rejected = true while
    // preserving metadata.idToken so /connect can still display the account label.
    const resolve = vi.fn().mockResolvedValue({
      type: "oauth",
      access: "",
      refresh: "",
      expires: 0,
      metadata: { idToken: "preserved-label-only-id-token", rejected: true },
    })

    const resolved = await resolveProviderCredentialDetails(
      { integration: { connection: { active, resolve } } },
      { id: "gateway-sso", identity: "company-okta", identityToken: "id", settings: {} },
    )

    expect(resolved).toBeUndefined()
  })
})
