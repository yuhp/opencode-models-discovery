# `/connect` and Auth-Backed Discovery

For custom OpenAI-compatible providers, you define the provider in `opencode.json` so OpenCode and this plugin know the provider identity, package, and `baseURL`.

However, you do not need to hardcode `apiKey` in `opencode.json` when the provider credential is managed through OpenCode's native `/connect` command.

The plugin provides auth-backed model discovery and runtime execution across both **OpenCode v2** and **OpenCode v1**, utilizing the native credential architecture appropriate for each host generation.

---

## OpenCode v2 Integration Credentials

OpenCode v2 features a first-class Integration subsystem (`ctx.integration`) and an event-driven lifecycle. The V2 adapter seamlessly links provider model discovery and runtime LLM execution with OpenCode v2's `/connect` workflows.

### Example V2 Configuration

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-models-discovery@2.6.1"
  ],
  "providers": {
    "deepseek-custom": {
      "name": "DeepSeek Custom",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.deepseek.com",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/models"
        }
      }
    }
  }
}
```

Notice that `settings.apiKey` is completely omitted.

### Usage Workflow

1. Run `/connect` in the OpenCode v2 TUI.
2. Select your provider (`DeepSeek Custom` / `deepseek-custom`).
3. Enter your API key.
4. Model discovery triggers immediately, populating available models in your session without requiring a restart.
5. Selecting a discovered model and sending a prompt authenticates successfully.

### Enterprise OIDC / Shared `identities` (OpenCode v2)

OpenCode v2 also supports shared top-level `identities` (`type: "oidc"`) referenced via `providers.<id>.identity`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-models-discovery@2.6.1"
  ],
  "identities": {
    "company-sso": {
      "type": "oidc",
      "name": "Company SSO",
      "issuer": "https://id.example.com",
      "client_id": "example-client-id",
      "scope": "openid email profile offline_access",
      "token": "id"
    }
  },
  "providers": {
    "gateway-sso": {
      "name": "Enterprise Gateway",
      "package": "@opencode/ai/providers/openai-compatible",
      "identity": "company-sso",
      "settings": {
        "baseURL": "https://gateway.example.com/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "litellm",
          "identityToken": "id"
        }
      }
    }
  }
}
```

- Set `modelsDiscovery.identityToken` to `"id"` when the gateway validates the OIDC ID token (`identities.<name>.token: "id"`). Leave it omitted or `"access"` when the gateway expects the OAuth `access` token.
- `type: "command"` identities run inside OpenCode's internal `Identity.Service` without persisting a connection visible to `@opencode/plugin`'s `ctx.integration.connection` API, so plugin-side discovery requires OAuth/OIDC (`type: "oidc"`) connections.

### How OpenCode v2 Credential Integration Works

1. **Native Integration Registration & Deduplication**:
   - The plugin registers an API-key authentication method via `ctx.integration.transform` for standard discovery-enabled providers, while skipping providers configured with `providers.<id>.identity` so `/connect` preserves OpenCode's exclusive SSO sign-in flow.
   - The integration ID strictly aligns with the provider ID (`provider.id`), preventing duplicate entries from appearing in the `/connect` menu.
   - An optional `settings.integrationID` can override the integration target if you want to share credentials across multiple provider definitions.

2. **Real-time Event Reactivity**:
   - The plugin subscribes to host lifecycle events: `credential.updated`, `credential.switched`, `integration.updated`, and `config.updated`.
   - When you connect, update, switch, or disconnect credentials in `/connect`, the plugin immediately triggers an inventory refresh and re-evaluates provider authorization without requiring a process restart.

3. **Static vs. Dynamic Provider Authentication Binding**:
   - **Static credentials** (`settings.apiKey`, `/connect` API keys, and `env` connections): the provider controller (`src/v2/catalog.ts`) binds `draft.integrationID` on the editor and injects memory-only `Authorization: Bearer <key>` headers into `draft.headers`.
   - **Dynamic OAuth / OIDC credentials** (`type: "oauth"`): short-lived tokens are used ephemerally for same-origin discovery and metadata requests only (never forwarded to cross-origin `modelInfoEndpoint` URLs) and are **not** written into static `draft.headers.authorization`. Runtime chat-request authentication and silent token renewal remain owned by OpenCode's native `ModelResolver` (and `draft.integrationID` is left untouched on `identity`-backed providers).
   - **Account-Scoped Discovery Cache**: when V2 caching is enabled, cache keys include the configured `identity` name and active `connectionID` (never raw tokens). Routine background token renewals keep the same `connectionID` (cache hit), while switching accounts invalidates the cache automatically.

4. **Credential Revocation & Cleanup**:
   - When credentials are deleted or disconnected in `/connect`, the event stream fires and the resolver observes the missing credential.
   - The controller explicitly cleans up and deletes `draft.headers.authorization` in runtime memory, preventing revoked static credentials from remaining active.

5. **Credential Resolution Precedence (V2)**:
   - **Providers with `providers.<id>.identity` (exclusive SSO mode)**:
     1. Active usable OAuth/OIDC connection resolved for the provider / identity (`access` token by default, or `metadata.idToken` when `modelsDiscovery.identityToken` is `"id"`). Connections reporting `needs_auth` or invalidated via `metadata.rejected` are rejected.
     2. Fail closed with an authentication error (`settings.apiKey`, saved API keys, and environment variables are never used as fallbacks).
   - **Standard providers (no `providers.<id>.identity`)**:
     1. Explicit `providers.<id>.settings.apiKey` (highest priority).
     2. Active usable Integration credential resolved via `ctx.integration.connection.active` and `resolve` matching `settings.integrationID` (if set), `provider.integrationID`, or `provider.id` (API keys, OAuth access tokens, or environment connections).
     3. Unauthenticated (for local engines such as LM Studio, Ollama, or vLLM).

---

## OpenCode v1 Auth-Store Integration

OpenCode v1 does not have the V2 plugin integration API. Instead, the V1 adapter integrates with OpenCode's host-managed auth store and XDG files.

### Example V1 Configuration

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    "opencode-models-discovery@2.6.1"
  ],
  "provider": {
    "test_provider": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Test Provider",
      "options": {
        "baseURL": "http://127.0.0.1:4000/v1",
        "modelsDiscovery": {
          "enabled": true
        }
      }
    }
  }
}
```

Then run `/connect`, select the provider ID, and save the API key there.

### Credential Resolution Precedence (V1)

1. `provider.<name>.options.apiKey` (explicit setting).
2. OpenCode resolved provider key, when available during plugin startup.
3. Host auth store (`auth.json`) for same-id `type: "api"` credentials.

### Notes for V1 Fallback

- OpenCode's provider resolution API can time out inside the V1 `config` hook, so the plugin includes a fallback for `/connect` API-key credentials.
- The fallback first respects `OPENCODE_AUTH_CONTENT`, then reads a host-specific auth store location derived from `xdg-basedir`.
- When `OPENCODE=1` is present, the plugin reads `~/.local/share/opencode/auth.json`.
- When `MIMOCODE=1` is present, the plugin reads `~/.local/share/mimocode/auth.json`.
- When neither host marker is present, the plugin defaults to `~/.local/share/opencode/auth.json`.

---

## Security & Privacy Guarantees

Regardless of host generation (V1 or V2):

- **No Config Tampering**: The plugin never writes recovered API keys or secrets back into `opencode.json`.
- **No Cache Leakage**: Resolved secrets are never saved to V1 XDG cache files or V2 `ctx.storage` cache records. Cache stores strictly retain metadata, raw model IDs, and enrichments.
- **No Diagnostic Leakage**: Raw credentials and Authorization headers are masked and redacted from agent tools (`models_discovery_status`), RPC outputs, and logging.
