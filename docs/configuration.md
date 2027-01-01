# Configuration Guide

This plugin discovers models for OpenAI-compatible providers and merges them into the active OpenCode config at startup.

The package supports both OpenCode v1 and OpenCode v2 through separate host adapters. OpenCode v2 is the stable, primary integration; OpenCode v1 remains a legacy compatibility adapter.

For a step-by-step conversion between the two configuration formats, see [Migrating Configuration from OpenCode v1 to OpenCode v2](migrate-v1-to-v2.md).

## OpenCode v2 configuration (stable support)

OpenCode v2 uses `plugins` and `providers`. The plugin can be declared directly as a package name in `plugins`. Discovery configuration is read from `providers.<id>.settings.modelsDiscovery`; it is not read from `provider.<id>.options.modelsDiscovery` or `plugins[].options.providers`.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-models-discovery@2.7.0"
  ],
  "providers": {
    "my-provider": {
      "name": "My AI Provider",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.example.com/v1",
        // Optional: omit if managing credentials interactively via OpenCode '/connect'
        "apiKey": "{env:PROVIDER_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "models.dev",
          "smartModelName": true,
          "cache": {
            "enabled": true,
            "ttlSeconds": 86400 // Cache for 24 hours
          },
          "models": {
            "includeBy": [{ "field": "id", "match": "^gpt-" }]
          }
        }
      }
    }
  }
}
```

The V2 options are the same discovery options described below, except that their path starts with `providers.<id>.settings.modelsDiscovery`. V2 defaults the discovery endpoint to `/v1/models`, uses a default request timeout of 5000 ms, and requires `enabled: true` for the provider to participate. When discovery is explicitly enabled, the adapter attempts the configured model-list endpoint regardless of the provider package; the endpoint must return an OpenAI-compatible model-list response. For a provider such as DeepSeek that exposes `/models`, set `"endpoint": "/models"`. Local plugin development should use a directory URL such as `file:///absolute/path/to/opencode-models-discovery/dist`; OpenCode v2 does not accept a direct path to a JavaScript entry file.

### Pruning the OpenCode v2 catalog

Set `providers.<id>.settings.modelsDiscovery.pruneMissing` to `true` to remove source models that do not match a discovered `id` or `modelID` after filtering. The default is `false`. A failed refresh reuses the last successful inventory.

**An empty inventory skips pruning.** For example, if a filter selects two of 23 built-in models, those two remain. If the filter selects none, all 23 remain, even after a successful response. This also protects the catalog when the first request fails.

The plugin applies the same rule to all models it sees, regardless of their origin. Models that OpenCode adds later can still appear. For example, on OpenCode 2.2.5, explicitly configured models were applied after the plugin ran. Enforce access restrictions at the provider.

### Credentials in OpenCode v2

OpenCode v2 providers do not require a hardcoded `apiKey` in `opencode.json`. You can manage credentials via `/connect`:

1. Leave `apiKey` out of `providers.<id>.settings`.
2. Run `/connect` in the OpenCode v2 TUI and select your provider.
3. Enter your API key (or sign in with an OAuth/OIDC provider).
4. The plugin automatically detects the new credential, discovers models, and attaches runtime authentication without restarting OpenCode.

Optionally, you can set `providers.<id>.settings.integrationID` if you want a provider to reuse credentials from a differently named integration.

#### OIDC / Shared `identities` (`identityToken`)

When a provider uses a shared top-level OpenCode v2 `identities.<name>` OIDC entry via `providers.<id>.identity`, the plugin gives that SSO connection exclusive precedence for model discovery (ignoring `settings.apiKey`, saved API keys, and environment variables) and leaves runtime chat-token injection and automatic renewal to OpenCode's native `ModelResolver`.

By default, discovery sends the OAuth `access` token (`"access"`). If your gateway (for example, an OIDC-authenticated LiteLLM deployment configured with `identities.<name>.token: "id"`) validates the OIDC ID token instead, set `providers.<id>.settings.modelsDiscovery.identityToken` to `"id"`:

```jsonc
{
  "identities": {
    "company-sso": {
      "type": "oidc",
      "name": "Company SSO",
      "issuer": "https://id.example.com",
      "client_id": "example-client-id",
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

Accepted `identityToken` values are `"access"` (default) and `"id"` (`credential.metadata.idToken`). Note that `type: "command"` identities execute inside OpenCode's internal `Identity.Service` without persisting an integration connection visible to `@opencode/plugin`. See [Connect and Auth Documentation](connect-and-auth.md) for full details.

The V2 adapter does not use the V1 persisted disk-cache format or V1 XDG auth-store fallback. V2 caching is disabled by default. When `modelsDiscovery.cache.enabled` is `true`, V2 stores the raw model-list response and enrichment results through the host-provided `ctx.storage` API. `ttlSeconds` defaults to `86400` seconds (24 hours). The `models_discovery_status` tool accepts `rawCache: true` to include cached raw models and enrichments in its report. The V2 adapter also provides the native TUI commands `/models-discovery-refresh` and `/models-discovery-console`, plus the `models_discovery_refresh` and `models_discovery_status` agent tools. `/models-discovery-console` opens a unified console for browsing Providers → models → structured model metadata and for inspecting or clearing caches. Use `/models-discovery-console status --provider hyy` to filter the browser to one Provider. Per-model overrides use the `overrides:<providerID>:<modelID>` storage namespace and are independent from discovery cache clearing. After rebuilding a local plugin, restart the OpenCode v2 background service with `opencode service restart`.

On a V2 cache hit, Bifrost, vLLM, llama-swap, OmniRoute, OpenRouter, Otari, GoModel, Rapid-MLX, and Splash reapply their inline metadata parsers to the cached model list using the current discovery settings. Formats that use a separate metadata source reuse their saved enrichment results.

### Hot-reloading and Deleting Settings in OpenCode v2

OpenCode v2 watches `opencode.json` and emits `config.updated` lifecycle events when the file changes. The plugin subscribes to these events and automatically refreshes provider configurations and discovered models.

> **Important (Host In-Memory Merge Behavior)**:
> In current OpenCode v2 versions, the host merges updated provider `settings` into its in-memory provider state rather than replacing the settings object:
> - **Modifying setting values** (e.g. changing `"smartModelName": true` to `"smartModelName": false`): The host overwrites the setting in memory with the new value, and discovery refreshes immediately with the new setting.
> - **Deleting setting keys** (e.g. removing `"smartModelName"` entirely): Because the key is absent in the updated file, the host's in-memory merge does not remove the existing key. `ctx.provider.list()` continues to return the previously loaded setting.
>
> **Best Practices**:
> 1. To disable a previously configured feature (such as `smartModelName` or `cache.enabled`), explicitly configure `"smartModelName": false` instead of deleting the property.
> 2. If you delete settings keys and want in-memory provider configurations to reset to default values, restart the OpenCode background service:
>    ```bash
>    opencode service restart
>    ```

## OpenCode v1 configuration

The remainder of this guide documents the OpenCode v1 adapter. Use `provider.<name>.options.modelsDiscovery` for provider-specific behavior. This is the supported provider-level configuration boundary for OpenCode v1.

OpenCode's own provider config still controls provider identity, npm package, `baseURL`, credentials, and provider availability. This plugin controls model discovery for providers that OpenCode has made available.

V1 is the legacy compatibility path. Its existing configuration, XDG cache,
auth fallback, and helper commands remain supported, but new V2 lifecycle,
storage, RPC, TUI, and override capabilities are not backported by default.

## Provider-Level Configuration (OpenCode v1)

Each provider can configure discovery behavior through `provider.<name>.options.modelsDiscovery`:

```json
{
  "plugin": ["opencode-models-discovery"],
  "provider": {
    "lmstudio": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "LM Studio",
      "options": {
        "baseURL": "http://127.0.0.1:1234/v1",
        "modelsDiscovery": {
          "enabled": true,
          "models": {
            "includeBy": [
              { "field": "id", "match": "^llama" }
            ]
          },
          "smartModelName": true
        }
      }
    }
  }
}
```

| Option | Type | Description |
|--------|------|-------------|
| `provider.<name>.options.modelsDiscovery.enabled` | `boolean` | Force enable or disable discovery for a single provider |
| `provider.<name>.options.modelsDiscovery.endpoint` | `string` | Provider-specific models endpoint as an origin-relative path beginning with `/`. Defaults to `/v1/models` |
| `provider.<name>.options.modelsDiscovery.timeoutMs` | positive finite `number` | Per-request timeout for the provider's models and provider-specific metadata endpoints. Defaults to `3000` |
| `provider.<name>.options.modelsDiscovery.modelInfoEndpoint` | `string` | Override a format-specific metadata endpoint as an origin-relative path or complete URL. Defaults to `/v1/model/info` for `"litellm"` and `"litellm-inline"`, `/api/v1/models` for `"lmstudio"`, `/v1/models/capabilities` for `"localai"`, and `/api/show` for `"ollama"`; for `"aiproxy"`, it overrides the models.dev fallback URL. For `"cliproxyapi"`, set a same-origin endpoint with `client_version` to fetch the [Codex catalog](#cliproxyapi-model-info) |
| `provider.<name>.options.modelsDiscovery.modelInfoFormat` | `string` | Model info response format. Currently supports `"aiproxy"`, `"bifrost"`, `"cliproxyapi"`, `"gomodel"`, `"gproxy"`, `"litellm"`, `"litellm-inline"`, `"localai"`, `"models.dev"`, `"vllm"`, `"lmstudio"`, `"llama-swap"`, `"omniroute"`, `"openrouter"`, `"otari"`, `"rapid-mlx"`, `"splash"`, and `"ollama"` |
| `provider.<name>.options.modelsDiscovery.modelInfoAliases` | `Record<string, string>` | Maps a discovered model id to the models.dev catalog key that describes it, for `"models.dev"`, `"aiproxy"`, and `"cliproxyapi"`. Use when a provider exposes renamed or plan-specific ids. Keys and values must be non-empty strings; invalid entries are rejected by the v1 hook validator and ignored by the v2 parser |
| `provider.<name>.options.modelsDiscovery.filterNonChat` | `boolean` | When model info is available, skip models whose `model_info.mode` is not `chat`. Defaults to `true` |
| `provider.<name>.options.modelsDiscovery.models.includeRegex` | `string[]` | Shortcut regex allow-list for discovered model ids only |
| `provider.<name>.options.modelsDiscovery.models.excludeRegex` | `string[]` | Shortcut regex deny-list for discovered model ids only |
| `provider.<name>.options.modelsDiscovery.models.includeBy` | `{ field: string, equals: string \| number \| boolean \| null }[]` or `{ field: string, match: string }[]` | Allow-list for top-level raw provider model fields |
| `provider.<name>.options.modelsDiscovery.models.excludeBy` | `{ field: string, equals: string \| number \| boolean \| null }[]` or `{ field: string, match: string }[]` | Deny-list for top-level raw provider model fields |
| `provider.<name>.options.modelsDiscovery.smartModelName` | `boolean` | Use human-friendly display names instead of raw discovered model ids; when names collide, append the model owner to distinguish them |
| `provider.<name>.options.modelsDiscovery.cache.enabled` | `boolean` | Opt in to provider-scoped cached filtered and enriched model configurations; defaults to `false` |
| `provider.<name>.options.modelsDiscovery.cache.ttlSeconds` | non-negative finite `number` | Cache lifetime in seconds; defaults to `86400` |

Recommended approach:

1. Keep the plugin entry simple: `"plugin": ["opencode-models-discovery"]`.
2. Put endpoint, enablement, and model filtering rules on each provider.
3. Use `modelsDiscovery.endpoint` whenever a provider does not follow the usual `/v1/models` convention.
4. Use OpenCode `/connect` credentials or `provider.<name>.options.apiKey` for secrets; do not duplicate API keys unless needed.

If `provider.<name>.options.modelsDiscovery.endpoint` is omitted, the plugin uses `/v1/models`.

Endpoint paths are resolved from the provider URL origin, not appended to a versioned `baseURL` path. For example, with `baseURL: "https://gateway.example/v1beta"`, `endpoint: "/v1/models"` requests `https://gateway.example/v1/models`. Discovery always uses the provider host; use the provider `baseURL` to select a different host.

The config hook waits up to `5000` milliseconds for discovery by default. When one or more providers set `modelsDiscovery.timeoutMs` above that value, the hook uses the largest configured provider timeout instead. This gives a slow provider enough time to inject its discovered models before OpenCode continues startup.

For a provider whose models or provider-specific metadata endpoint needs more than the default `3000` milliseconds, configure a larger timeout on that provider:

```json
{
  "provider": {
    "slow-gateway": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://gateway.example.com/v1",
        "modelsDiscovery": {
          "enabled": true,
          "timeoutMs": 15000
        }
      }
    }
  }
}
```

This allows up to `15000` milliseconds for each discovery request to `slow-gateway` and raises the config hook wait budget to the same value. Other providers keep their own request timeouts.

For V2, enabled caches are stored through OpenCode's `ctx.storage` rather than as hand-editable files. The cache stores the provider's valid raw discovery models and the enrichment results needed to rebuild the current V2 projection. A fresh cache hit skips provider and metadata requests but re-runs the shared normalization, filtering, classification, enrichment, naming, and V2 mapping pipeline. This keeps cache behavior aligned with current discovery rules, while the host-managed storage boundary means users cannot conveniently edit the cache by hand.

## Persisted Model Discovery Cache

Caching is disabled unless `modelsDiscovery.cache.enabled` is explicitly `true`. When enabled, a provider's latest successful filtered and metadata-enriched discovered model configurations are cached in plugin-owned XDG data at:

```text
${XDG_DATA_HOME}/opencode-models-discovery/providers/provider-<encoded-provider-id>.json
```

When `XDG_DATA_HOME` is unset, the plugin uses the `xdg-basedir` data-directory fallback. Provider ids are encoded before being used in file names. Cache files are never written to OpenCode or Mimocode auth locations, including `${xdgData}/opencode/auth.json` and `${xdgData}/mimocode/auth.json`.

```json
{
  "modelsDiscovery": {
    "cache": {
      "enabled": true,
      "ttlSeconds": 86400
    }
  }
}
```

A fresh cached model set is injected without requesting the provider models endpoint, resolving credentials, or repeating metadata enrichment. Once expired, the plugin refreshes it live. If the refresh fails, the expired cached models are not injected; only explicit `provider.<name>.models` entries remain active.

Each cache file contains a version, provider id, normalized base URL, endpoint, fetch time, and the final discovered model configurations, including enriched OpenCode capability metadata. Models rejected by filters, categorization, or metadata enrichment eligibility are not cached. It never contains API keys, authorization headers, credentials, or raw model-info endpoint responses. A cache file with another provider identity or an unsupported schema version is treated as a cache miss.

Saved per-model overrides are separate from plugin-generated cached model configurations and are managed through `/models-discovery:config`. Overrides merge recursively for objects, replace arrays, cannot change `id`, and apply only when the model is present in the current valid discovered model set. An override for a model absent from a refreshed model set stays saved but inactive until that model returns.

See [Persisted Model Discovery Cache](persisted-model-discovery.md) for the complete cache schema, lifecycle, override behavior, and security boundary.

## Model Assembly And Customization

For each eligible provider, the plugin produces its final model map in this order. The configuration path is `provider.<name>.models` for the V1 legacy adapter and `providers.<name>.models` for OpenCode v2:

1. Obtain the discovered model set from a fresh provider request or a valid persisted cache entry.
2. For a live request, apply model filters, build OpenCode model configuration, and apply the optional `modelInfoFormat` enrichment.
3. Apply saved plugin-managed per-model overrides when present.
4. Apply matching explicit `provider.<name>.models.<model-id>` (V1) or `providers.<name>.models.<model-id>` (V2) configuration from `opencode.json`.
5. Preserve explicit model entries whose ids were not discovered as standalone models.

For a matching model id, the discovered or cached configuration is the base and explicit configuration is a recursive override. Nested objects merge, while arrays and scalar values replace the existing value. The discovered model id remains authoritative, so an explicit `id` value cannot rename it.

### OpenCode v2

OpenCode v2 uses `providers` and represents model variants as an array of entries with `id` and `settings` fields:

```jsonc
{
  "providers": {
    "gateway": {
      "models": {
        "example-model": {
          "options": {
            "customRouting": true
          },
          "variants": [
            { "id": "none", "settings": { "reasoningEffort": "none" } },
            { "id": "low", "settings": { "reasoningEffort": "low" } },
            { "id": "high", "settings": { "reasoningEffort": "high" } }
          ]
        },
        "manual-only-model": {
          "name": "Manual Only Model"
        }
      }
    }
  }
}
```

### OpenCode v1 legacy adapter

The following uses the V1 configuration shape. V1 uses `provider` and the legacy object form for `variants`:

```json
{
  "provider": {
    "gateway": {
      "models": {
        "example-model": {
          "options": {
            "customRouting": true
          },
          "variants": {
            "high": {
              "reasoningEffort": "high"
            }
          }
        },
        "manual-only-model": {
          "name": "Manual Only Model"
        }
      }
    }
  }
}
```

If `example-model` was discovered with a name, limits, modalities, and capability metadata, those fields remain available and the explicit customization is merged on top. `manual-only-model` remains available even if the provider does not return it from its discovery endpoint.

OpenCode validates each model against its own model schema before plugins run. Use documented model fields such as `options` or `variants` for custom values; arbitrary top-level keys are removed by OpenCode and cannot be merged by this plugin. For V2, use the array form shown above; the object-shaped `variants` example is only for the V1 legacy adapter.

The persisted cache stores only the filtered and enriched discovered base models. It does not store explicit `provider.<name>.models` (V1) or `providers.<name>.models` (V2) configuration, so explicit customizations are applied from the active OpenCode config on every startup. This keeps provider inventory data separate from user configuration.

## Default Enablement

1. `provider.<name>.options.modelsDiscovery.enabled = true` forces discovery for that provider.
2. `provider.<name>.options.modelsDiscovery.enabled = false` disables discovery for that provider.
3. If `enabled` is omitted, `OPENCODE_MODELS_DISCOVERY_DEFAULT_ENABLED` controls the default when set.
4. If the environment variable is omitted or invalid, the built-in default is `true`.
5. OpenCode `enabled_providers` and `disabled_providers` control whether providers are available at all. This plugin does not override those OpenCode provider availability settings.

Accepted false values are `false`, `0`, `no`, and `off`. Accepted true values are `true`, `1`, `yes`, and `on`. Invalid values warn and fall back to `true`.

## Model Filters

Provider-level filters live under `provider.<name>.options.modelsDiscovery.models`.

Prefer `includeBy` and `excludeBy` for model filtering. They work for `id` and for other top-level raw fields returned in the provider's `/v1/models` response.

Use `includeBy` or `excludeBy` with `field: "id"` and `match` when filtering model ids by regex. This is the recommended form for new config.

`includeRegex` and `excludeRegex` are retained as shortcuts for id-only regex filtering. They are regular expressions evaluated against the discovered model id and cannot filter non-id fields.

Use `includeBy` and `excludeBy` when filtering by top-level fields returned in the provider's raw `/v1/models` response. Each rule must include exactly one of:

- `equals`: strict equality against `string`, `number`, `boolean`, or `null` field values
- `match`: regular expression matching against string field values

```json
{
  "modelsDiscovery": {
    "models": {
      "excludeBy": [
        { "field": "available", "equals": false },
        { "field": "id", "match": "embedding" }
      ],
      "includeBy": [
        { "field": "id", "match": "^deepseek" }
      ]
    }
  }
}
```

`includeBy` keeps a model when it matches at least one rule. `excludeBy` removes a model when it matches any rule, and exclusion wins when both include and exclude rules match. Missing fields do not match. Nested paths, type coercion, arrays, and objects are not supported.

`includeBy` and `excludeBy` can replace `includeRegex` and `excludeRegex` for id filtering by using `field: "id"` with `match`.

### Filter Order And Combination

`includeBy` and `excludeBy` are cumulative. A model must pass `includeBy` first, then `excludeBy`, before it can be injected.

Recommended field-filter order is:

1. `includeBy`
2. `excludeBy`

Within that order:

- `includeBy` is an allow-list: when configured, a model must match at least one rule.
- `excludeBy` is a deny-list: when a model matches any rule, it is removed.
- `excludeBy` wins over `includeBy` when both match the same model.

`includeRegex` and `excludeRegex` are retained as legacy id-only shortcuts. They are not fully cumulative with each other: when `includeRegex` is configured, the model id only needs to match `includeRegex`, and `excludeRegex` is not applied. `excludeRegex` is applied only when `includeRegex` is not configured.

Prefer `includeBy` and `excludeBy` with `field: "id"` and `match` when you need both allow-list and deny-list regex behavior for model ids.

Provider-specific raw fields such as `available` are not part of the generic OpenAI-compatible model list contract. The plugin does not hardcode provider-specific behavior; use `includeBy` or `excludeBy` only when your provider returns the field.

## Legacy Global Config

Version `1.0.0` ignores legacy plugin-level discovery configuration at runtime. It still detects legacy config so users can migrate.

Legacy plugin-level options:

- `discovery.enabled`
- `providers.include`
- `providers.exclude`
- `models.includeRegex`
- `models.excludeRegex`
- `smartModelName`

When legacy global config is detected, the plugin logs a warning, shows a toast, and injects `/models-discovery:migrate` to guide migration. The legacy fields do not change discovery behavior.

Use `/models-discovery:config` for assistant-guided provider-level setup. Use `/models-discovery:migrate` when legacy plugin-level config is detected.

Community provider examples live in [`docs/config_example/`](config_example/).

## Model Metadata Enrichment

The generic OpenAI-compatible `/v1/models` endpoint only guarantees a small model list shape. Extra metadata such as context limits, tool calling, reasoning, image input, or structured output is provider-specific, so metadata enrichment is opt-in.

The plugin currently supports the following model info formats:

| Format | Source | Requires `modelInfoEndpoint` | Notes |
|--------|--------|------------------------------|-------|
| `"aiproxy"` | AIProxy's discovered `/models` entries plus models.dev | No | Maps inline AIProxy limits, pricing, and declared effort tiers; models.dev supplies general metadata |
| `"bifrost"` | Fields in Bifrost's `/v1/models` response | No | Reads Bifrost inline limits, modalities, and base pricing when present |
| `"cliproxyapi"` | CLIProxyAPI's Codex catalog and models.dev | For the Codex catalog | Uses the normal model list for discovery. Reads declared limits and efforts from exact catalog matches and uses models.dev for fallback metadata |
| `"gomodel"` | Fields in GoModel's `/v1/models` response | No | Reads inline `metadata` limits, capabilities, and pricing; skips non-`chat` modes when enabled |
| `"gproxy"` | Fields in GPROXY's `/v1/models` response and optional catalog endpoint | No | Reads inline limits, modalities, tool parameters, and reasoning levels; optionally supplements missing fields via a single `modelInfoEndpoint` request |
| `"litellm"` | Provider-specific model info endpoint | No | Uses `/v1/model/info` by default; set `modelInfoEndpoint` to override it |
| `"litellm-inline"` | LiteLLM's `/v1/model/info` plus the inline `/v1/models` fields | No | Uses `/v1/model/info` by default; adds modalities and capability flags from the model-info entry while inline `mode` and `max_input_tokens`/`max_output_tokens` take precedence |
| `"models.dev"` | `https://models.dev/models.json` | No | Uses the public models.dev metadata index; supplements reasoning variants from `api.json`; limits advertised inline by the provider take precedence |
| `"vllm"` | Fields in the provider's `/v1/models` response | No | Reads vLLM-style `max_model_len` when present |
| `"rapid-mlx"` | Fields in Rapid-MLX's `/v1/models` response | No | Reads inline `max_model_len`, `capabilities`, and `reasoning_parser`; skips entries without the `text` capability when enabled |
| `"splash"` | Fields in Splash's `/v1/models` response | No | Reads inline `context_length`/`max_model_len`, `input_modalities`, `vision`, and `reasoning` efforts; ignores the byte/pixel/page `limits` object |
| `"lmstudio"` | LM Studio 0.4.0+ `/api/v1/models` inventory | No | Uses `/api/v1/models` by default; set `modelInfoEndpoint` for another path |
| `"llama-swap"` | Fields in llama-swap's `/v1/models` response | No | Reads inline context, modalities, function-calling, and reasoning-effort metadata when present |
| `"omniroute"` | Fields in OmniRoute's `/v1/models` response | No | Reads inline limits (`context_length`, falling back to the `max_input_tokens` window), modalities, and capabilities when present; skips non-`chat` `mode` entries when `filterNonChat` is enabled |
| `"openrouter"` | Fields in OpenRouter's `/v1/models` response | No | Reads OpenRouter inline limits, modalities, pricing, capabilities, and reasoning metadata when present |
| `"otari"` | Fields in Otari's `/api/v1/models` response | No | Reads token limits, base token and cache prices, modalities, tools, and reasoning efforts |
| `"ollama"` | Ollama's `/api/show` per-model endpoint | No | Uses `/api/show` by default; makes one POST per discovered model id; set `modelInfoEndpoint` for another path or a proxy URL |
| `"localai"` | LocalAI's `/v1/models/capabilities` listing | No | Uses `/v1/models/capabilities` by default; reads `context_size`, declared modalities, and `chat`/`vision`/`tools`/`thinking` capability flags; set `modelInfoEndpoint` for another path |

> **Configuration syntax**: All examples below use the primary **OpenCode v2** configuration shape (`providers.<id>.settings.modelsDiscovery`). The discovery options (`enabled`, `modelInfoFormat`, `models`, `smartModelName`, etc.) are identical between versions; for legacy OpenCode v1, place the same options under `provider.<id>.options.modelsDiscovery` (with `plugin: ["opencode-models-discovery"]` and `npm: "@ai-sdk/openai-compatible"`).

### AIProxy Metadata

Use `modelInfoFormat: "aiproxy"` when the configured model-list endpoint returns AIProxy's inline `limits` and `pricing` fields. The plugin makes no second request to AIProxy. It also fetches models.dev for general metadata and display names, then overlays valid AIProxy values. Limits advertised inline in the model-list entry are kept as the base, so they win over models.dev before the AIProxy `limits` block is applied. Explicit model configuration remains highest priority.

```jsonc
{
  "providers": {
    "aiproxy": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://aiproxy.example/api",
        // Optional: omit if managing credentials via OpenCode '/connect'
        "apiKey": "{env:AIPROXY_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/api/models",
          "modelInfoFormat": "aiproxy"
        }
      }
    }
  }
}
```

For each discovered model, the plugin reads:

- `limits.max_input_tokens` → `limit.input`
- `limits.max_output_tokens` → `limit.output`
- `pricing.input_per_1m_usd` → `cost.input`
- `pricing.output_per_1m_usd` → `cost.output`
- `pricing.cache_read_per_1m_usd` → `cost.cache_read`

AIProxy's prices are already USD per million tokens; they are not rescaled. Finite non-negative prices, including zero, are preserved. Missing or malformed fields do not overwrite existing catalog values. `pricing.cache_write_5m_per_1m_usd` is currently ignored because its duration-specific meaning does not map unambiguously to OpenCode's generic cache-write cost.

The plugin does not infer total context by adding `max_input_tokens` and `max_output_tokens`. It updates input/output limits only when a valid context limit is already available. Models with no models.dev match therefore retain the conservative host context default in V2, and V1 leaves an incomplete limit unset.

#### Reasoning effort variants

AIProxy can advertise supported efforts on each model-list entry with `capabilities.reasoning` and `capabilities.effort_tiers`:

```json
{
  "id": "gpt-6-luna",
  "capabilities": {
    "reasoning": true,
    "effort_tiers": ["low", "medium", "high", "xhigh", "max"]
  }
}
```

Recognized effort tiers are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`; each becomes an OpenCode variant with the same `reasoningEffort` value. Unknown values are ignored. A present `effort_tiers` list is authoritative, including an empty or unrecognized-only list, so the plugin will not invent fallback tiers in that case. If the field is absent, the AIProxy enricher adds no variants; OpenCode V2's existing low/medium/high fallback can still apply when the model is otherwise marked as reasoning. The plugin never infers `xhigh` or `max` from a model name; AIProxy must advertise them for each supported model.

`modelInfoEndpoint`, when set for this format, overrides the models.dev metadata URL (default `https://models.dev/models.json`). It does not override `modelsDiscovery.endpoint`, which remains the AIProxy model-list endpoint.

### llama-swap Model Info

Use `modelInfoFormat: "llama-swap"` for a [llama-swap](https://github.com/mostlygeek/llama-swap) provider. It reads llama-swap's inline metadata from the same `/v1/models` response and does not make another metadata request.

```jsonc
{
  "providers": {
    "llama-swap": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "llama-swap"
        }
      }
    }
  }
}
```

For each discovered model, the plugin resolves `limit.context` from the positive values in `context_length` and `meta.n_ctx`. When both are present, it uses the smaller value as the effective context window: `context_length` may describe the model's declared or configured maximum, while `meta.n_ctx` may describe the context allocated by the loaded llama.cpp instance. This avoids advertising a context window larger than either value. When only one is present, that value is used; when neither is valid, the context limit remains unset. Because llama-swap does not always report a distinct output limit, the plugin resolves a safe default output limit bounded by the context window and capped at OpenCode's default 32,000 output tokens. Optional `meta.llamaswap.max_input_tokens` and `meta.llamaswap.max_output_tokens` values override the corresponding limits when present. It maps `architecture.input_modalities` and `architecture.output_modalities` to lower-case OpenCode modalities, and maps `capabilities.function_calling` or a `tools` entry in `supported_parameters` to `tool_call`. When `smartModelName: true` is set, a non-empty llama-swap `name` becomes the display name. Missing or malformed metadata is left unset.

The plugin also reads reasoning-effort metadata from `meta.llamaswap.reasoning`. llama-swap passes a model's `metadata` block through to this location unchanged, so a `metadata.reasoning` entry in the llama-swap config becomes the source of truth for reasoning discovery. The block supports three fields:

- `supported: false` marks the model as not supporting reasoning. The plugin suppresses generated variants for that model.
- `efforts` is a list of reasoning-effort levels, for example `["low", "medium", "high", "xhigh"]`. The plugin builds one model variant per level and sends the selected level as `reasoningEffort` on each request.
- `default` records the level the model uses when no variant is selected. The plugin does not send this field; the server applies its own default.

Effort names are case-sensitive; non-string and blank entries are ignored. With `supported: true`, a missing or malformed list leaves V2's default effort choices available. An explicit `efforts: []` keeps reasoning enabled but publishes no effort choices. See the [llama-swap configuration example](./config_example/llama-swap.md) for a complete setup.

### OmniRoute Model Info

Use `modelInfoFormat: "omniroute"` for an [OmniRoute](https://github.com/diegosouzapw/OmniRoute) provider. It reads OmniRoute's documented inline metadata from the same `/v1/models` response and does not make another metadata request.

```jsonc
{
  "providers": {
    "omniroute": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:20128/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "omniroute"
        }
      }
    }
  }
}
```

For each discovered model, the plugin maps `context_length`, `max_input_tokens`, and `max_output_tokens` to `limit.context`, `limit.input`, and `limit.output`. `context_length` is preferred; when it is absent but `max_input_tokens` is a positive number — as reported by generic OpenAI-compatible gateways — that input window becomes the context limit, so inline limits still apply without a gateway-specific field. The plugin maps `input_modalities` and `output_modalities` to lower-case OpenCode modalities, translating `SPEECH` to `audio` and ignoring unsupported values. When no valid input modalities are reported, `capabilities.vision: true` enables `text` and `image` input. The plugin also maps OmniRoute's `attachment`, `reasoning`, `tool_calling`, `structured_output`, and `temperature` capability booleans.

When `filterNonChat` is enabled, a model whose inline `mode` field is a non-empty string other than `chat` — the convention LiteLLM-style gateways use for embeddings, rerankers, image generation, and speech endpoints — is skipped. Models without a `mode` field are kept.

When OmniRoute advertises service-tier metadata through `capabilities.service_tiers`, `service_tiers`, or `additional_speed_tiers`, supported tiers become OpenCode variants with request-body overlays. `priority` and `fast` are normalized to a `fast` variant that sends `service_tier: "fast"`; `flex` becomes a `flex` variant. Reasoning-effort variants remain available alongside service-tier variants. Missing or malformed metadata is left unset.

This format is intentionally explicit because these fields are OmniRoute extensions to the generic OpenAI-compatible model-list response. For the most complete OmniRoute integration, including dynamic provider support, use OmniRoute's official `@omniroute/opencode-plugin`.

### OpenRouter Model Info

Use `modelInfoFormat: "openrouter"` for an [OpenRouter](https://openrouter.ai/) provider. It reads OpenRouter's inline metadata from the same `/v1/models` response and does not make another metadata request.

```jsonc
{
  "providers": {
    "openrouter": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://openrouter.ai/api/v1",
        // Optional: omit if managing credentials via OpenCode '/connect'
        "apiKey": "{env:OPENROUTER_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "openrouter",
          "smartModelName": true
        }
      }
    }
  }
}
```

For each discovered model, the plugin maps `context_length` and `top_provider.max_completion_tokens` to context and output limits, `architecture` modalities to OpenCode modalities, and OpenRouter's prompt/completion and cache pricing to per-million-token costs. It maps `supported_parameters` entries for tools and temperature, and converts `reasoning.supported_efforts` into reasoning variants. A non-empty `name` is used as the display name when `smartModelName` is enabled. Missing or malformed metadata is left unset without preventing discovery.

### Otari Model Info

Use `modelInfoFormat: "otari"` with the [Otari gateway](https://otari.ai/). Set the discovery endpoint explicitly because the hosted catalog lives at `/api/v1/models`. The plugin reads metadata from that same response.

```jsonc
{
  "providers": {
    "otari": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.otari.ai/api/v1",
        "apiKey": "{env:OTARI_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/api/v1/models",
          "modelInfoFormat": "otari",
          "smartModelName": true
        }
      }
    }
  }
}
```

Otari supplies `context_window` and `max_output_tokens`. Remove any manual `limit` or `cost` overrides for models that should follow the catalog. The `pricing` fields already use prices per million tokens. OpenCode estimates costs from base input, output, cache read, and cache write rates. Conditional multipliers and pricing tiers can change the final charge.

With `filterNonChat` enabled, the plugin skips models with a nonempty `type` other than `chat`. Models without a type remain available. Models marked `private_only` require an encrypted relay and are always skipped.

When Otari lists `supported_parameters`, the plugin enables tool calling only for models that advertise `tools` or `tool_choice`. It offers reasoning levels only when Otari lists them in `reasoning.supported_efforts`.

### Bifrost Model Info

Use `modelInfoFormat: "bifrost"` for a Bifrost AI Gateway provider. It reads inline metadata from the same `/v1/models` response and does not make another metadata request. For the context window, it uses the smallest positive, finite value reported in `context_length` or `max_context_length`.

```jsonc
{
  "providers": {
    "bifrost": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "bifrost"
        }
      }
    }
  }
}
```

For each discovered model, the plugin maps Bifrost's reported `context_length`, `max_input_tokens`, and `max_output_tokens` to `limit.context`, `limit.input`, and `limit.output`. V2 preserves reported input and output limits even when context is missing; V1 requires context to emit limits. The plugin maps `architecture.input_modalities` and `architecture.output_modalities` to lower-case OpenCode modalities, translating Bifrost's `SPEECH` value to `audio` and ignoring unsupported values. Bifrost's `pricing.prompt` and `pricing.completion` are USD per-token rates; the plugin converts them to OpenCode's USD per-million-token `cost.input` and `cost.output` values. Costs are added only when both rates are available.

When Bifrost reports reasoning metadata with `reasoning.supported_efforts`, the plugin maps recognized efforts (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`) to OpenCode reasoning variants and marks the model as reasoning-capable. Other pricing fields, scoped pricing overrides, and tiered pricing are not represented by this format.

When `smartModelName: true` is set for the provider, Bifrost's `normalized_name` is used when it is available. Missing or malformed fields are left unset. The normal unpaginated Bifrost `/v1/models` request returns the complete aggregated list; avoid configuring a `page_size` unless you intentionally want a paged subset.

### CLIProxyAPI Model Info

Set `modelInfoFormat: "cliproxyapi"` for a CLIProxyAPI provider. The ordinary `/v1/models` response still determines which models are discovered. Set a same-origin `modelInfoEndpoint` with an explicit Codex `client_version` to request the supplemental catalog. Keep the regular discovery `endpoint` unversioned.

```jsonc
{
  "providers": {
    "cliproxyapi": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8317/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "cliproxyapi",
          "modelInfoEndpoint": "/v1/models?client_version=0.171.0"
        }
      }
    }
  }
}
```

The example selects a [Codex client version](https://github.com/openai/codex/releases/tag/rust-v0.171.0) that supports the extended effort levels. CLIProxyAPI can return different levels based on this version. The catalog request uses the provider's authorization and does not follow redirects.

- A catalog row supplements a discovered model only when its `slug` exactly matches the model id and is unique in the catalog. Catalog-only models are ignored.
- `context_window` (or `max_context_window` when absent or invalid) supplies context; `max_tokens` supplies the output limit. The normal model list and models.dev supply fallback limits. The existing V2 defaults apply when no source reports a field.
- An advertised `supported_reasoning_levels` list supplies reasoning choices. An empty list suppresses generated choices. The `ultra` variant uses the catalog's corresponding wire effort; it does not enable Codex's multi-agent mode.
- If the catalog is not configured or is unavailable, enrichment continues from the regular model list and models.dev. `modelInfoAliases` affects only the models.dev lookup. The models.dev request does not use the provider key.

### GPROXY Model Info

Use `modelInfoFormat: "gproxy"` for a GPROXY or Codex-channel provider. By default, it reads GPROXY's inline metadata directly from the `/v1/models` response without any additional network requests.

```jsonc
{
  "providers": {
    "gproxy": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://gproxy.example/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "gproxy"
        }
      }
    }
  }
}
```

For each discovered model, the plugin maps:
- `limit.context`: resolved from positive `context_window` and `max_context_window` values (taking the smaller value when both are present);
- `limit.input` and `limit.output`: from `max_input_tokens` and `max_output_tokens`;
- `metadataName` (when `smartModelName: true`): from `display_name`;
- `modalities`: maps `input_modalities` and `output_modalities` (`text`, `audio` [normalizing `speech` to `audio`], `image`, `video`, `pdf`);
- `toolCall`: inspects `supported_parameters` for `'tools'` or `'tool_choice'`;
- `reasoning` and reasoning variants: reads advertised effort levels from `reasoning_levels` or `supported_reasoning_levels` (supporting string lists or `[{ effort }]` objects). Advertised efforts are preserved verbatim without case folding or whitelist restriction, generating corresponding OpenCode reasoning variants. An explicit `thinking_supported: false` disables reasoning and suppresses variants.

On OpenCode V2, discovery also reads effort levels from `models[]` in the same response, matching its `slug` exactly against the discovered `data[].id`. The standard row's levels take precedence; the matching native row fills in missing or unusable levels before consulting a separate catalog. An explicit empty list blocks fallback. Only entries in `data[]` are discoverable, and this lookup does not make an extra request.

If a `modelInfoEndpoint` is configured (for example, `/v1/models` or a custom catalog path), the plugin fetches the catalog with one GET request when fresh discovery returns at least one valid model ID. An empty model list or a V2 discovery cache hit skips this request. The plugin matches catalog entries by `id` (in `data[]`) or `slug` (in `models[]`). On collisions the standard `data[]` entry supplies the catalog metadata, with `models[]` serving as a fallback for missing or unusable effort levels. An explicit empty level list blocks that fallback. Catalog-only extra models never surface. If the catalog request fails or times out, discovery continues using the main response.

### GoModel Model Info

Use `modelInfoFormat: "gomodel"` for a [GoModel](https://gomodel.enterpilot.io/) gateway. It reads the `metadata` block GoModel attaches to each `/v1/models` entry from the same response, without another metadata request.

```jsonc
{
  "providers": {
    "gomodel": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1",
        "apiKey": "{env:GOMODEL_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "gomodel"
        }
      }
    }
  }
}
```

| GoModel `metadata` field | OpenCode field | Notes |
|---|---|---|
| `context_window` | `limit.context` | Output defaults to `min(context, 32000)` when absent |
| `max_output_tokens` | `limit.output` | Bounded to context; kept alone when context is absent |
| `display_name` | Model display name | Used when `smartModelName` is enabled |
| `capabilities.vision` / `audio_input` / `video_input` / `pdf_input` | `modalities.input` | Adds `image` / `audio` / `video` / `pdf`; output stays `text` |
| `capabilities.function_calling` | `toolCall` | Boolean passthrough |
| `capabilities.structured_output` / `response_schema` | `structuredOutput` | `true` when either is `true` |
| `capabilities.reasoning` | `reasoning` | No custom effort variants |
| `pricing.input_per_mtok` / `output_per_mtok` | `cost.input` / `cost.output` | Required together; per million USD tokens |
| `pricing.cached_input_per_mtok` / `cache_write_per_mtok` | `cost.cache_read` / `cost.cache_write` | Optional; zero rates are preserved |
| `modes` | `filterNonChat` skip | Non-empty list without `chat` is skipped |

Pricing must use `USD` or omit `currency` (GoModel resolves an empty currency to USD). Tiers, recurring time windows, per-image rates, and unmapped metadata such as `rankings` and `pricing_sources` are ignored; missing metadata is left unset.

The model ID used for requests is unchanged.

### Rapid-MLX Model Info

Use `modelInfoFormat: "rapid-mlx"` for a [Rapid-MLX](https://github.com/raullenchai/Rapid-MLX) server on Apple Silicon. Rapid-MLX adds limits and capability fields to each `/v1/models` entry, so no other metadata request is made.

```jsonc
{
  "providers": {
    "rapid-mlx": {
      "name": "Rapid-MLX",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8000/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "rapid-mlx"
        }
      }
    }
  }
}
```

| Rapid-MLX field | OpenCode field | Notes |
|---|---|---|
| `max_model_len` | `limit.context` | Served window for the loaded model; output defaults to `min(context, 32000)` |
| `context_window` | `limit.context` | Used only when `max_model_len` is absent |
| `capabilities` contains `vision` | `modalities.input` | `["text", "image"]`; output stays `text` |
| `capabilities` contains `tools` | `toolCall` | `false` for chat entries without `tools` |
| `reasoning_parser` / `always_reasoning` | `reasoning` | `true` when a parser is set or reasoning is always on |
| `capabilities` without `text` | `filterNonChat` skip | Embedding, rerank, audio, and image-generation entries |

Entries without these fields are left unset. The model ID used for requests is unchanged.

### Splash Model Info

Use `modelInfoFormat: "splash"` for Inco AI's Splash servers. Splash adds context, modality, vision, and reasoning fields to each `/v1/models` entry, so no other metadata request is made. The plugin reads entries from `data` only and ignores the top-level `models` catalog, so models are not duplicated.

```jsonc
{
  "providers": {
    "splash": {
      "name": "Splash",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8000/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "splash"
        }
      }
    }
  }
}
```

| Splash field | OpenCode field | Notes |
|---|---|---|
| `context_length` | `limit.context` | Positive finite integer; falls back to `max_model_len` |
| `max_model_len` | `limit.context` | Used only when `context_length` is absent or not a positive finite integer |
| `input_modalities` | `modalities.input` | Lower-cased and filtered to OpenCode modalities (`text`, `image`, `pdf`, `audio`, `video`); defaults to `["text"]` when missing or empty |
| `vision` | `modalities.input`, `attachment` | `true` ensures `image` is included and marks the model attachment-capable |
| `reasoning.thinks` | `reasoning` | Maps Splash's thinking flag directly |
| `reasoning.efforts` | `variants` | Recognized efforts (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) become reasoning variants |
| `reasoning.off` | `variants` | Adds a `none` variant that sends `reasoning_effort: "none"` |

Attachments are `true` when `vision` is `true` or any declared input modality is non-text, and `false` when Splash explicitly reports a text-only model. Splash's `limits` object carries request byte, image pixel, and PDF page caps rather than token limits, so it is never read; output limits stay unset and fall back to the plugin's default output limit. Tool calling is left unset so existing defaults remain unchanged.

### LiteLLM Model Info

LiteLLM exposes a richer `/v1/model/info` endpoint in addition to the OpenAI-compatible `/v1/models` endpoint.

Set `modelInfoFormat` to `"litellm"` to enable it. The plugin requests `/v1/model/info` by default; set `modelInfoEndpoint` only when the provider uses another path.

```jsonc
{
  "providers": {
    "litellm": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:4000/v1",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/v1/models",
          "modelInfoFormat": "litellm",
          "smartModelName": true
        }
      }
    }
  }
}
```

When model info is available, the plugin uses LiteLLM `model_info` fields to populate OpenCode model configuration:

- A non-empty `display_name` is used as the display name when `smartModelName` is enabled.
- `max_input_tokens` (or `max_tokens` fallback) becomes `limit.context` and `limit.input`; `max_output_tokens` (or `max_tokens` when strictly smaller than context) becomes `limit.output`, bounded by the context and default token limit
- `modalities.input` and `modalities.output` become `modalities`, normalized to lowercase (`speech` becomes `audio`) and limited to `text`, `audio`, `image`, `video`, and `pdf`; the undeclared side defaults to `["text"]`, but a declared side that contains no supported values makes the whole declaration untrustworthy and the existing configuration is left untouched
- `supports_vision: true` without `modalities` falls back to input `["text", "image"]`
- `supports_reasoning` enables `reasoning`
- `supports_*_reasoning_effort` and `supported_openai_params` create reasoning `variants`: `low`, `medium`, and `high` are kept unless the matching flag is explicitly `false`, while `none`, `minimal`, `xhigh`, and `max` require the flag to be `true`
- `input_cost_per_token` and `output_cost_per_token` become `cost.input` and `cost.output` (per million tokens; only when both sides are present, explicit `0` is kept)
- `cache_read_input_token_cost` and `cache_creation_input_token_cost` become `cost.cache_read` and `cost.cache_write` when positive
- `supports_function_calling` becomes `tool_call` when it is a boolean
- A non-empty `supported_openai_params` list determines `temperature` by whether it includes `"temperature"`
- By default, entries whose `model_info.mode` is not `chat` are skipped

### LiteLLM Inline Model Info

Use `modelInfoFormat: "litellm-inline"` when a LiteLLM proxy enriches its discovery inventory with inline limits but keeps modalities and capability flags in the model-info listing. A LiteLLM proxy's `/v1/models` response usually carries `mode`, `max_input_tokens`, and `max_output_tokens` but no modalities, while `/v1/model/info` reports `supports_vision`, `supports_reasoning`, and `supports_function_calling` — and sometimes a `mode` the inventory entry omits.

This format makes one request to `/v1/model/info` (overridable with `modelInfoEndpoint`) and combines both sources per model:

- a positive inline `max_input_tokens` sets the context and input limits. In that case, inline `max_output_tokens` takes precedence when present; otherwise the output limit from model info is retained. Without a valid inline input limit, the model-info limits are used;
- `supports_vision` and declared `modalities` come from the model-info entry, so image input is reported even when the inventory has no modality fields;
- `supports_reasoning` and `supports_function_calling` set `reasoning` and `tool_call`;
- when `filterNonChat` is enabled, the first non-empty `mode` wins: inline first, then model info. A non-chat value skips the model; if both are absent, it is kept.

```jsonc
{
  "providers": {
    "my-gateway": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://gateway.example/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "litellm-inline"
        }
      }
    }
  }
}
```

Unlike `"litellm"`, this format tolerates a model-info entry that lacks limits, and unlike `"omniroute"`, it reads modalities from the model-info listing instead of the inventory. Missing or malformed metadata is left unset.

### vLLM Model Info

Use `modelInfoFormat: "vllm"` for a vLLM-compatible provider whose `/v1/models` response includes a numeric `max_model_len` field for each model. This does not make another metadata request.

```jsonc
{
  "providers": {
    "local-vllm": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8000/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "vllm"
        }
      }
    }
  }
}
```

For each discovered model with a positive numeric `max_model_len`, the plugin sets `limit.context` and `limit.output` to that value. `max_model_len` represents the total request sequence length shared by prompt and generated tokens; it is not used as an independent input limit.

`max_model_len` is not part of the standard OpenAI-compatible `/v1/models` response. If a vLLM deployment or proxy does not expose it, discovery still succeeds but no limit is added. This format does not infer reasoning, tool-calling, modalities, or other capabilities.

### LM Studio Model Info

Use `modelInfoFormat: "lmstudio"` with LM Studio 0.4.0+, which officially released the native v1 REST API and `GET /api/v1/models`, to discover models through `/v1/models` and enrich them from `/api/v1/models`. Set `modelInfoEndpoint` only when LM Studio uses another inventory path.

```jsonc
{
  "providers": {
    "lmstudio": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:1234/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "lmstudio"
        }
      }
    }
  }
}
```

Only models returned by `/v1/models` are injected. A model is enriched only when its `id` exactly matches an inventory `key`; inventory-only models are not injected. `modelsDiscovery.endpoint` controls discovery, while `modelsDiscovery.modelInfoEndpoint` controls the inventory request.

When available, the plugin sets `limit.context` from the largest loaded instance `config.context_length`, otherwise it uses `max_context_length`. LM Studio does not report a distinct output limit, so the plugin resolves a safe default output limit bounded by the context window and capped at OpenCode's default 32,000 output tokens. The plugin maps `capabilities.vision` to image input and `capabilities.trained_for_tool_use` to `tool_call`. Its reported reasoning options are the source of truth for variants: `off`, `low`, `medium`, `high`, and `xhigh` become variants, with `off` sent as `reasoningEffort: "none"`; `on` and unknown options are omitted because they are not concrete OpenAI-compatible efforts. Missing or malformed metadata is left unset without preventing discovery.

### Ollama Model Info

Use `modelInfoFormat: "ollama"` for Ollama providers. Ollama's OpenAI-compatible `/v1/models` response only contains ids, so the plugin discovers models normally and then calls Ollama's native `POST /api/show` once per discovered model to read context length and capabilities.

```jsonc
{
  "providers": {
    "ollama": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:11434/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "ollama"
        }
      }
    }
  }
}
```

The endpoint defaults to `/api/show` on the provider base URL origin, so `http://127.0.0.1:11434/v1` becomes `http://127.0.0.1:11434/api/show`. Set `modelInfoEndpoint` only for a non-standard path or a proxy URL. Requests use the configured `timeoutMs` and are limited to four concurrent calls. A failed, timed-out, or malformed per-model response only disables enrichment for that model; discovery continues and other models are still enriched.

Context length is resolved in this order:

1. `num_ctx` from the model's `parameters` string, when positive;
2. `model_info.<general.architecture>.context_length`, then `model_info.<details.family>.context_length`;
3. any other positive `*.context_length` entry in `model_info`;
4. a top-level `context_length`.

`num_ctx` is preferred because it is the only intentional effective-context signal the model exposes. The `model_info` values are architecture-derived maxima and are used when `num_ctx` is absent or invalid. The plugin does not clamp `num_ctx` to the architecture maximum, and it cannot see server-wide runtime overrides such as `OLLAMA_CONTEXT_LENGTH`. When no value is available, the model keeps the host default context limit.

Capabilities are mapped as follows: `vision` or `images` adds image input, `audio` adds audio input, `thinking` sets `reasoning`, and `tools`, `function_calling`, or `tool_calling` sets `tool_call`. When `filterNonChat` is enabled, a model whose capabilities contain `embedding` but not `completion` is skipped.

### LocalAI Model Info

Use `modelInfoFormat: "localai"` for LocalAI providers. LocalAI's OpenAI-compatible `/v1/models` response only contains ids, but its `/v1/models/capabilities` endpoint lists the real limits and modalities for every loaded model, so the plugin makes a single request for the whole catalog instead of one per model.

```jsonc
{
  "providers": {
    "localai": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "localai"
        }
      }
    }
  }
}
```

The endpoint defaults to `/v1/models/capabilities` on the provider base URL origin, so `http://127.0.0.1:8080/v1` becomes `http://127.0.0.1:8080/v1/models/capabilities`. Set `modelInfoEndpoint` only for a non-standard path or a proxy URL. A failed, timed-out, or malformed response only disables enrichment; discovery continues with the host defaults.

Fields are mapped as follows:

- `context_size` sets the context limit; the output limit is the context window capped at the default output token limit, so small windows such as `4096` produce `output: 4096`.
- `input_modalities` and `output_modalities` set the declared modalities after normalization; the `vision` capability flag adds image input when no modalities are declared.
- The `tools` and `thinking` capability flags map to `tool_call` and `reasoning`.
- When `filterNonChat` is enabled, a model whose `capabilities` list does not contain `chat` is skipped.

The parser also accepts the object form of `capabilities` (`{ "chat": true, "vision": true }`) used by LocalAI's `/api/models/capabilities`, so either endpoint shape can be pointed at with `modelInfoEndpoint`.

### models.dev Metadata

Use `modelInfoFormat: "models.dev"` to enrich discovered models from the public [models.dev](https://models.dev) metadata index.

This project is not affiliated with, endorsed by, or sponsored by [models.dev](https://models.dev/).

The catalog defaults to `https://models.dev/models.json`. To use a mirror instead, set `modelInfoEndpoint` to its complete URL.

```jsonc
{
  "providers": {
    "openrouter": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://openrouter.ai/api/v1",
        // Optional: omit if managing credentials via OpenCode '/connect'
        "apiKey": "{env:OPENROUTER_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "models.dev"
        }
      }
    }
  }
}
```

When a discovered model can be matched to models.dev metadata, the plugin may populate:

- `limit.context`, `limit.input`, and `limit.output`
- `attachment`
- `reasoning`
- `tool_call`
- `structured_output`
- `temperature`
- `modalities`

The current models.dev flat data uses an organization/model-keyed object. Its `limit` object is singular, and its `context`, `input`, and `output` fields are independently optional. `structured_output` and `temperature` may also be omitted; the plugin leaves omitted fields unset rather than inferring `false`.

On OpenCode v2, when discovery would generate low, medium and high variants for a reasoning model, it uses the named effort values (such as `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or provider-declared custom effort tiers) from the model's `reasoning_options` when available. Explicit variants in the discovery data take priority. OpenCode merges discovered variants with user configuration and the provider adapter handles the selected `reasoningEffort` setting. The plugin supplements the default flat catalog with [the provider catalog](https://models.dev/api.json). A custom `modelInfoEndpoint` is the sole reference for that provider.

Effort choices check the provider's specific route first (e.g. `openrouter/bytedance-seed/seed-2.0-mini`), falling back to the canonical model route or an unambiguous short model ID. Models declaring non-effort reasoning controls (such as `toggle` or `budget_tokens`), empty choices, `default`-only choices, or when supplemental catalog requests fail gracefully fall back to standard `low`, `medium`, and `high` variants.

For gateways that expose inline limits on their `/v1/models` entries, those values take precedence over matching models.dev limits. The plugin reads `context_length` or `max_context_length` for the context window and `max_completion_tokens` or `max_output_tokens` for the output budget, then fills any remaining gap from models.dev. This keeps gateways that front several upstreams (for example a LiteLLM pool or a custom router) authoritative for what their own routes accept, while models.dev still supplies names and capabilities. A models.dev input limit is bounded by the effective context window.

Matching is intentionally conservative:

- Exact model ids are preferred.
- Provider ids are not used for models.dev matching; only the model id segment after the provider prefix is matched.
- Prefix matching is limited to strong model id segment variants, such as date-suffixed model ids.

If models.dev cannot be fetched, or if no safe match is found, discovery still succeeds and the plugin leaves metadata fields unset. It does not inject hardcoded default context or output limits for unknown models.

Because this option makes a public network request to models.dev during discovery, it is disabled unless explicitly configured.

#### Model ID Aliases (`modelInfoAliases`)

Some endpoints expose models under ids the catalog does not use. Kimi Code, for example, serves `k3.1-pro` while models.dev publishes the same model as `moonshotai/kimi-k3.1-pro`, and its `kimi-for-coding` alias points at K2.8 Preview. `modelInfoAliases` maps each discovered id to the catalog key that describes it:

```json
{
  "providers": {
    "kimi-code": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.kimi.com/coding/v1",
        "apiKey": "{env:KIMI_CODE_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/coding/v1/models",
          "modelInfoFormat": "models.dev",
          "modelInfoAliases": {
            "k3.1-pro": "moonshotai/kimi-k3.1-pro",
            "kimi-for-coding": "moonshotai/kimi-k2.8-preview"
          }
        }
      }
    }
  }
}
```

Alias rules:

- Aliases apply to models.dev lookups in `"models.dev"`, `"aiproxy"`, and `"cliproxyapi"`. They do not change how CLIProxyAPI Codex catalog slugs are matched.
- Keys match the discovered id exactly, then the id with any `:tag` suffix removed (Ollama-style tags).
- An alias replaces the models.dev lookup. If the aliased key has no match, the plugin does not retry with the original id, which could silently select a different model. Metadata from the provider is still used when available.
- On OpenCode v2, changing the alias map invalidates cached enrichments for that provider on the next refresh.

For providers with custom metadata paths or non-standard behavior:

```jsonc
{
  "providers": {
    "custom": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:9000/v1",
        "modelsDiscovery": {
          "modelInfoEndpoint": "/custom/model-info",
          "modelInfoFormat": "litellm",
          "filterNonChat": false
        }
      }
    }
  }
}
```

## Example Configurations

### Mixed Providers

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-models-discovery@2.7.0"
  ],
  "providers": {
    "lmstudio": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:1234/v1",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/v1/models",
          "models": {
            "includeBy": [
              { "field": "id", "match": "^gpt-" }
            ]
          },
          "smartModelName": true
        }
      }
    },
    "deepseek": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.deepseek.com",
        // Optional: omit if managing credentials via OpenCode '/connect'
        "apiKey": "example_api_key",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/models", // DeepSeek uses /models instead of /v1/models
          "smartModelName": true
        }
      }
    }
  }
}
```

In this example:

1. `lmstudio` explicitly enables discovery and uses the default `/v1/models` endpoint.
2. `lmstudio` limits discovery to model ids matching `^gpt-` with `includeBy`.
3. `deepseek` explicitly enables discovery but uses `"/models"` instead of `/v1/models`.
4. Credentials can be managed via environment variables or OpenCode `/connect`.

### Provider-First Style

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-models-discovery@2.7.0"
  ],
  "providers": {
    "ollama": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:11434/v1",
        "modelsDiscovery": {
          "enabled": true,
          "models": {
            "includeBy": [
              { "field": "id", "match": "^qwen/" }
            ]
          }
        }
      }
    },
    "deepseek": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.deepseek.com",
        // Optional: omit if managing credentials via OpenCode '/connect'
        "apiKey": "example_api_key",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/models",
          "smartModelName": true
        }
      }
    }
  }
}
```

In this example:

1. The plugin entry is simple and contains no legacy global discovery config.
2. `ollama` uses the default discovery path derived from its `/v1` baseURL.
3. `deepseek` does not rely on `/v1/models` and explicitly uses `"/models"`.
4. Each provider can evolve independently without changing global include or endpoint rules.

## Provider Filtering

For new configs, enable or disable discovery on the provider itself:

```jsonc
{
  "providers": {
    "ollama": {
      "settings": {
        "modelsDiscovery": {
          "enabled": true
        }
      }
    },
    "lmstudio": {
      "settings": {
        "modelsDiscovery": {
          "enabled": false
        }
      }
    }
  }
}
```

Legacy plugin-level provider filters are ignored in `1.0.0` and are shown here only to help identify config that should be migrated:

| Option | Type | Description |
|--------|------|-------------|
| `providers.include` | `string[]` | If non-empty, only these providers will be discovered |
| `providers.exclude` | `string[]` | These providers will be skipped when `include` is empty |

```json
{
  "plugin": [
    ["opencode-models-discovery", {
      "providers": {
        "include": ["ollama"],
        "exclude": ["lmstudio"]
      }
    }]
  ]
}
```

## Model Filtering Reference

Control which discovered models are auto-injected with provider-level field filters:

| Option (V2: `settings` / V1: `options`) | Type | Description |
|--------|------|-------------|
| `providers.<name>.settings.modelsDiscovery.models.includeBy` | `{ field: string, equals: string \| number \| boolean \| null }[]` or `{ field: string, match: string }[]` | If non-empty, only discovered models matching at least one rule will be added for this provider |
| `providers.<name>.settings.modelsDiscovery.models.excludeBy` | `{ field: string, equals: string \| number \| boolean \| null }[]` or `{ field: string, match: string }[]` | Discovered models matching any rule will be skipped for this provider |
| `providers.<name>.settings.modelsDiscovery.models.includeRegex` | `string[]` | Id-only shortcut for `includeBy` with `field: "id"` and `match` |
| `providers.<name>.settings.modelsDiscovery.models.excludeRegex` | `string[]` | Id-only shortcut for `excludeBy` with `field: "id"` and `match` |

Filtering only applies to auto-discovered models. Models already explicitly configured by the user are preserved.

```jsonc
{
  "providers": {
    "ollama": {
      "settings": {
        "modelsDiscovery": {
          "models": {
            "includeBy": [
              { "field": "id", "match": "^qwen/|gpt-4" }
            ],
            "excludeBy": [
              { "field": "id", "match": "embedding|test" }
            ]
          }
        }
      }
    }
  }
}
```

Legacy plugin-level model filters are ignored in `1.0.0`. Move them to `provider.<name>.options.modelsDiscovery.models` when you still need those filters. Prefer migrating regex id filters to `includeBy`/`excludeBy` rules using `field: "id"` and `match`; provider-level `includeRegex`/`excludeRegex` remain available as id-only shortcuts.
