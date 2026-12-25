# PR #288: OpenCode V2 Identity / OIDC and OAuth Credential Handling

## Status

- Pull request: [#288](https://github.com/yuhp/opencode-models-discovery/pull/288) (Merged in `v2.7.0`)
- Upstream host baseline analyzed: OpenCode `v2.6.6`
- Related documentation: [`../connect-and-auth.md`](../connect-and-auth.md), [`../configuration.md`](../configuration.md)

## Background

OpenCode V2 supports two distinct dynamic OAuth/OIDC credential models in addition to static API keys and environment variables. Prior to PR #288, `opencode-models-discovery` treated every resolved credential as a static API key (`credential.access` or `credential.key`), injected it into `Provider.Info.headers.authorization`, bound `draft.integrationID`, and registered a manual `"API key"` connect method on every discovery-enabled provider.

While that worked for static API keys (and was masked on most native Bearer OAuth routes), it broke enterprise SSO providers configured with OpenCode V2's top-level `identities` (`type: "oidc"`, especially gateways validating OIDC ID tokens).

---

## Upstream OpenCode V2 Credential Architecture (`v2.6.6`)

### 1. Provider-Scoped Integration OAuth

Used by provider integrations that register their own OAuth sign-in flow on `integrationID = provider.id` (for example, OpenCode's built-in `litellm` browser sign-in or custom OAuth plugins):

- **Storage**: Saved in `Credential.Service` under `integration_id = provider.id` (or `provider.integrationID`) as `{ type: "oauth", methodID, access, refresh, expires, metadata }`.
- **Runtime resolution & silent renewal**: On every model execution, `ModelResolver.prepare` (`packages/core/src/model-resolver.ts`) resolves `provider.integrationID ?? selected.providerID` through `integrations.connection.active()` and `integrations.connection.resolve()`. When an OAuth credential is within 5 minutes of `expires`, `Credential.refresh` (`packages/core/src/credential.ts`) renews it under a cross-process file lock and passes the fresh `credential.access` into package settings via `ProviderPackages.oauthTokenKey(specifier)` (`apiKey`, `authToken`, or `accessToken`).
- **No event on routine token renewal**: `Credential.refresh` deliberately does **not** publish `credential.updated` on routine background renewals (`"A routine renewal changes nothing clients show"`), publishing `credential.updated` only when a rejected renewal leaves the credential invalidated (`!value.access && !value.refresh`).

### 2. Shared Top-Level `identities` (`oidc` and `command`)

Configured under top-level `identities.<name>` in `opencode.json` and referenced on one or more providers via `providers.<id>.identity = "<name>"`:

1. **Provider projection & `/connect` exclusivity**:
   - `ConfigProviderPlugin` (`packages/core/src/config/plugin/provider.ts`) projects `providers.<id>.identity` onto `Provider.Info.experimental.identity` and skips adding `"Manually enter API Key"`.
   - `ConfigIdentityPlugin` (`packages/core/src/config/plugin/identity.ts`) runs immediately before `ConfigProviderPlugin` in `PluginInternal.post`, marks `editor.identity(providerID)`, and registers `"Sign in with <name>"` (`Identity.signIn`) on `integrationID = providerID` so `/connect` offers only the shared SSO sign-in.
2. **Storage namespace vs. validation entry (`identity:<name>` vs. `provider.id`)**:
   - So that multiple providers and MCP servers share a single SSO login, OIDC credentials are stored once in `Credential.Service` under `integration_id = "identity:<name>"` (`Identity.integrationID(name)`).
   - However, `"identity:<name>"` has **no** entry of its own in `Integration.Service`'s in-memory registry (`state.get().integrations.get("identity:<name>") === undefined`). The `Identity.signIn` implementation—including `identity.status(credential)`, which validates `Identity.owns` (`issuer` and `client_id` match), `credential.metadata?.rejected === true`, and `identity.token === "id"` requiring `metadata.idToken`—is registered on **`provider.id`**.
3. **Access token vs. ID token & external plugin SDK boundary**:
   - Whenever an OIDC sign-in requests `openid` (OpenCode's default scope), identity providers normally return **both** `access_token` (saved in `credential.access`) and `id_token` (saved in `credential.metadata.idToken`), regardless of whether `identities.<name>.token` is `"access"` (default) or `"id"`.
   - OpenCode's `toCredential` (`packages/core/src/identity/oidc.ts`) does **not** store `identities.<name>.token` in `credential.metadata`, and `@opencode/plugin` does **not** expose `Identity.Service` or top-level `identities` configuration on external `Plugin.Context`. (Consequently, `type: "command"` identities—which execute a local process inside `Identity.Service` without storing a credential in `Credential.Service`—cannot be read through `@opencode/plugin`'s `ctx.integration.connection` API.)
4. **Exclusive chat-time precedence (fail-closed)**:
   - When `provider.experimental.identity` is present, `ModelResolver.prepare` calls `Identity.Service.token(named)` exclusively (renewing 30 seconds ahead of expiry, checking `idToken` JWT `exp` when `token === "id"`, and substituting `{identity:<id>}` in header templates). It forces `settings.apiKey` to `false` (or `AISDK.IDENTITY_KEY` on `aisdk:*` routes) and never falls back to `settings.apiKey`, saved API keys, or environment connections.
5. **Invalidation on refused refresh (`Identity.invalidated`)**:
   - When an OIDC refresh token is rejected (`invalid_grant`, `invalid_client`, `unauthorized_client`, or missing renewed `idToken`), `Identity.invalidated` (`packages/core/src/identity.ts`) keeps the row active so another account cannot silently take over, zeroes `access: ""`, `refresh: ""`, `expires: 0`, and sets `metadata: { ...credential.metadata, rejected: true }`—**preserving `metadata.idToken`** so `/connect` can still render the user's email/name label alongside `needs_auth`.

---

## Prior Plugin Behavior (`<= v2.6.1`) & Header Precedence Analysis

### 1. Direct Failures on `identity` (OIDC) Providers

- **Wrong token sent for ID-token gateways**: `resolveProviderCredential()` only inspected `credential.access`, causing `HTTP 401` during `/v1/models` and `/v1/model/info` requests against gateways (such as enterprise LiteLLM deployments) that validate OIDC `id_token`s.
- **Broken exclusivity**: `resolveProviderCredential()` and `discoverInventory()` checked `settings.apiKey` first and could fall back to legacy `key` or `env` connections when signed out of SSO.
- **Spurious `/connect` & `integrationID` mutations**: `ctx.integration.transform` added `{ type: "key", label: "API key" }` and `catalog.ts` set `draft.integrationID` on `identity`-backed providers.
- **Account-unaware cache & cross-origin headers**: `DiscoveryCacheIdentity` lacked account/identity scoping, and `Authorization: Bearer` was attached even when `modelInfoEndpoint` pointed to a different origin.

### 2. Why Static `draft.headers.authorization` Rarely Surfaced on Regular OAuth—and Where It Still Matters

In `<= v2.6.1`, `catalog.ts` wrote `draft.headers = { ...draft.headers, authorization: "Bearer <discovery-time-token>" }` onto `Provider.Info`, which `Model.Service` merged into `model.headers`. Because routine OAuth renewals in `Credential.refresh` emit no event, that header stayed frozen at the `t = 0` discovery token.

Inspecting OpenCode `v2.6.6`'s two request executors explains why this went unreported on standard configs while remaining hazardous on edge paths:

- **Native `@opencode/ai/providers/*` path (`packages/ai/src/route/send.ts`)**:
  Most V2 providers use `@opencode/ai/providers/openai-compatible` (and `AISDKNative.rewrite` automatically rewrites `@ai-sdk/openai-compatible` to that built-in native package). In `send.ts`, `Headers.fromInput({ ...input.headers, ...input.request.http?.headers })` seeds `model.headers` **first**, and `Auth.toEffect(input.auth)` applies `{ authorization: "Bearer <fresh>" }` **afterward** via `Headers.setAll`. Whenever native `Auth` produced an `authorization` header, the fresh token overwrote the stale `draft.headers.authorization`, masking the bug in normal Bearer usage.
- **Paths where freezing dynamic tokens in `draft.headers.authorization` still causes failures or leakage**:
  1. **Unmapped `aisdk:*` third-party packages (`packages/core/src/aisdk.ts`)**: `AISDK` passes `info.headers` into per-request `callOptions.headers`; Vercel AI SDK's `combineHeaders` overlays `callOptions.headers` *over* the SDK's `apiKey` `Authorization` header, so the expired `t = 0` token overwrites the refreshed token.
  2. **Custom `{identity:<id>}` header templates**: When `provider.headers` references `{identity:<id>}` in a custom header (e.g. `X-Gateway-Token`), `Identity.requestHeaders` deliberately omits `Authorization: Bearer` and `ModelResolver` sets `apiKey: false` (`Auth.none`). `Auth.none` leaves `draft.headers.authorization` untouched, forwarding the stale Bearer header.
  3. **Non-`authorization` auth schemes & `Auth.none` transitions**: Routes authenticating with `x-api-key` or `x-goog-api-key` (or falling back to `Auth.none` after sign-out) do not overwrite `authorization`, and `Provider.Info.headers` exposes the raw JWT across in-memory provider snapshots (`ctx.provider.list()`).

---

## How PR #288 Addresses OAuth and OIDC Providers

1. **Ephemeral dynamic tokens (`dynamic: true` vs. `false`)**:
   - `resolveProviderCredentialDetails()` classifies `credential.type === "oauth"` as `dynamic: true` (and static keys / env vars as `dynamic: false`).
   - `src/v2/index.ts` splits resolved providers into `discoveryProviders` (carrying the ephemeral token for `discoverInventory()`) and `catalogProviders` (`apiKey: undefined` whenever `dynamic: true`), so OAuth/OIDC JWTs are never frozen into `draft.headers.authorization`.
   - Regular (non-`identity`) OAuth providers still retain `draft.integrationID` and existing `/connect` methods, letting `ModelResolver` inject and refresh `credential.access` on every request, while `identity` providers omit both `draft.integrationID` and the `"API key"` connect method.
2. **Explicit OIDC token selection (`modelsDiscovery.identityToken`)**:
   - Adds `modelsDiscovery.identityToken?: "access" | "id"` (default `"access"`, plus forward-compatible `credential.metadata?.token === "id"`), reading `credential.metadata.idToken` in `"id"` mode and failing closed (`undefined`) when absent.
3. **Exclusive `identity` resolution**:
   - When `provider.experimental.identity` is set, bypasses `settings.apiKey`, `key` credentials, and `env` connections, and aborts discovery with `isAuthError: true` when no usable token is available.
4. **Same-origin `Authorization` guard (`isSameOrigin`)**:
   - Sends `Authorization: Bearer` on discovery and enrichment fetches only when the target URL shares `new URL(baseURL).origin`.
5. **Identity- and connection-scoped discovery cache**:
   - Adds `authIdentity` and `connectionID` (`connection.id` / `env:<name>`, never raw tokens) to `DiscoveryCacheIdentity`. Routine token renewals preserve `connection.id` (cache hit), whereas switching accounts or re-authenticating changes `connection.id` (cache invalidation).

---

## Review Hardening Applied on Top of `c22a223`

Cross-checking PR #288 against OpenCode `v2.6.6` Core and the shared enrichment pipeline identified three items that were resolved prior to merge:

1. **`needs_auth` and `metadata.rejected` enforcement in real OpenCode `v2.6.6` (`src/v2/credential-resolver.ts`)**:
   - Because `Integration.Service` holds no entry for `"identity:<name>"`, calling `integration.connection.active("identity:<name>")` **before** `active(provider.id)` returned the stored credential from `credentials.list("identity:<name>")` without running `ConfigIdentityPlugin`'s `identity.status(credential)` check (`connection.status` was `undefined`), bypassing `needs_auth` when `issuer`/`client_id` changed or the sign-in was rejected. Resolution now queries `provider.integrationID` and `provider.id` first, tracks rejected connection IDs so `identity:<name>` fallback cannot resurrect them, and only falls back to `identity:<name>` when the provider entry has no active connection.
   - Because `Identity.invalidated()` sets `metadata.rejected = true` while preserving `metadata.idToken` for `/connect` labels, `extractOAuthToken()` now explicitly rejects `metadata?.rejected === true` so invalidated ID tokens are never sent in `identityToken: "id"` mode.
2. **Graceful degradation on malformed `modelInfoEndpoint` (`src/core/enricher-resolver.ts`)**:
   - Wrapped `buildModelInfoURL(context.baseURL, ...)` and deferred enricher construction inside `try / catch` blocks so a malformed `modelInfoEndpoint` (such as `'//['`) logs a warning and degrades gracefully to inline or unenriched discovery rather than throwing `TypeError: Invalid URL` out of `discoverInventory`.
3. **Documentation updates (`docs/configuration.md`, `docs/connect-and-auth.md`)**:
   - Documented `providers.<id>.settings.modelsDiscovery.identityToken` (`"access" | "id"`), V2 `providers.<id>.identity` exclusive precedence (including the `@opencode/plugin` boundary for `type: "command"` identities), account-scoped caching, and dynamic vs. static credential header behavior.
