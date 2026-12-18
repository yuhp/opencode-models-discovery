# Issue #278: OpenCode v2.6.0 Forwards `settings.modelsDiscovery` into Model Requests

## Status

- Tracking issue: [#278](https://github.com/yuhp/opencode-models-discovery/issues/278) (Closed)
- Fix PR: [#279](https://github.com/yuhp/opencode-models-discovery/pull/279) (Merged in `v2.6.0`)
- Upstream trigger: OpenCode `v2.6.0` ([`anomalyco/opencode#69839`](https://github.com/anomalyco/opencode/pull/69839))
- Related architecture note: [`opencode-v2-settings-merge-on-reload.md`](./opencode-v2-settings-merge-on-reload.md)

## Problem Summary

Starting in OpenCode `v2.6.0`, unrecognized keys under `providers.<id>.settings` are forwarded as top-level fields in outgoing model API requests (`POST /v1/chat/completions` and `POST /v1/responses`).

Because OpenCode v2 plugins read provider-scoped configuration from `providers.<id>.settings.modelsDiscovery`, OpenCode `v2.6.0` treats `modelsDiscovery` as an unknown native provider option and serializes it directly into the outbound JSON payload:

```json
{
  "model": "example-model",
  "messages": [{ "role": "user", "content": "hi" }],
  "modelsDiscovery": {
    "enabled": true,
    "endpoint": "/v1/models"
  }
}
```

Strict OpenAI and OpenAI-compatible gateways reject the request with `HTTP 400` (for example, `{"detail": "Unsupported parameter: modelsDiscovery"}`). This occurs even when `"modelsDiscovery": { "enabled": false }` or `"modelsDiscovery": null` is configured alongside statically declared models.

## Upstream Request Forwarding Path (`OpenCode v2.6.0`)

1. **`Provider.Settings` & `Provider.nativeSettings`** (`packages/schema/src/provider.ts`, `packages/core/src/provider.ts`):
   OpenCode strips only its own reserved provider keys (`timeout`, `headerTimeout`, `chunkTimeout`, `compaction`, `cache`, `transport`, `encoding`, `tls`) and forwards every remaining key in `provider.settings` to model construction.
2. **`AISDKNative.nativeOptions`** (`packages/core/src/aisdk-native.ts`):
   Keys not present in OpenCode's built-in AI SDK option translation table (`OPTIONS`) are preserved `"as written"` in the model's `native` options.
3. **`Protocol.withNative`** (`packages/ai/src/route/protocol.ts`):
   Any key in `request.native` not listed in the protocol's typed `nativeKeys` is merged into the outgoing JSON request body (top-level when `nativeField` is undefined, which applies to both Chat Completions and Responses).

## Why Deleting `modelsDiscovery` in `controller.transform` Does Not Work

OpenCode activates plugins in three ordered groups (`packages/core/src/plugin/internal.ts`):

1. `internal.pre` (built-in catalog and provider plugins such as `ModelsDevPlugin`)
2. External user plugins (including `opencode-models-discovery`'s `setupV2`)
3. `internal.post` (including `ConfigProviderPlugin`, which overlays user `opencode.json` onto `Provider` state)

Every `Provider` state rebuild (`State.create` in `packages/core/src/state.ts`) starts from `initial: () => new Map()` and replays all registered `provider.transform` callbacks in registration order. Because `controller.transform` is registered during `setupV2` (step 2), it always executes **before** `ConfigProviderPlugin` (step 3). Deleting `draft.settings.modelsDiscovery` in step 2 would be immediately overwritten when step 3 applies `opencode.json`.

## Fix Architecture & `capturedOptions` Lifecycle (PR #279)

To strip `modelsDiscovery` after `ConfigProviderPlugin` runs while keeping the options readable across refreshes, `setupV2` maintains a plugin-private `capturedOptions = new Map<string, unknown>()` keyed by `provider.id` and lazily registers a post-config `provider.transform` (`registerDiscoveryFilter`).

### Phase 1: Plugin Startup (`setupV2`)

1. `setupV2` registers `controller.transform` (position `[2]` in the transform chain).
2. `setupV2` runs an initial `ctx.provider.list()` check. Because `internal.post` (`ConfigProviderPlugin`) has not activated yet, `settings.modelsDiscovery` is not present (`hasDiscoverySettings === false`).
3. `registerDiscoveryFilter` is **not** registered yet so that it will not land ahead of `ConfigProviderPlugin`. A bounded background poll (250 ms intervals) and `ctx.event.subscribe` wait for user config activation.

### Phase 2: Post-Config Activation (First Read, Capture, and Strip)

1. After `setupV2` returns, OpenCode activates `ConfigProviderPlugin`, which appends its transform at position `[3]` and populates `provider.settings` (including `modelsDiscovery`).
2. On the next `syncConfiguredProviders()` pass:
   - **When `settings` is read**: `configuredProviders()` calls `ctx.provider.list()`, observes `entry.settings.modelsDiscovery !== undefined`, and marks `hasDiscoverySettings = true`.
   - **When the filter is registered, stored in `capturedOptions`, and stripped**:
     `syncConfiguredProviders()` executes:
     ```ts
     if (configured.hasDiscoverySettings) {
       filterRegistration ??= registerDiscoveryFilter(ctx.provider, capturedOptions)
       await filterRegistration
     }
     ```
     Because `ConfigProviderPlugin` is already at `[3]`, `registerDiscoveryFilter` is appended at position `[4]` and synchronously triggers a full `Provider` state replay in this fixed order:
     ```text
     [1] internal.pre (ModelsDevPlugin, built-in providers)
      ↓
     [2] controller.transform (injects discovered models, auth headers, integrationID; never writes settings)
      ↓
     [3] internal.post / ConfigProviderPlugin (writes opencode.json settings, including modelsDiscovery)
      ↓
     [4] registerDiscoveryFilter:
          ├─ 1. capturedOptions.clear()
          ├─ 2. capturedOptions.set(provider.id, provider.settings.modelsDiscovery)
          └─ 3. delete draft.settings?.modelsDiscovery
     ```
3. `refreshInventoryInternal()` then fetches `/v1/models` and calls `controller.replaceInventory()` (`ctx.provider.reload()`), replaying `[1] → [2] → [3] → [4]`. Discovered models are published, and the committed `provider.settings` snapshot no longer contains `modelsDiscovery`.

### Phase 3: In-Memory Manual Refreshes (`/models-discovery-refresh`)

During manual refreshes without a config file change, `ctx.provider.list()` returns the post-`[4]` state where `entry.settings.modelsDiscovery` is `undefined`. `configuredProviders()` falls back to `capturedOptions.get(entry.id)`, preserving discovery options without needing an upfront `ctx.provider.reload()` that could momentarily clear discovered models.

### Phase 4: Config Edits and Key Deletion (`config.updated` / `opencode reload`)

When `opencode.json` changes, OpenCode's `ConfigEntryObserver` reloads disk entries and triggers `ctx.provider.reload()`, replaying `[1] → [2] → [3] → [4]` from an empty `Map`:

- **Modified sub-keys (e.g., changing `endpoint` or deleting `smartModelName`)**:
  `[3]` writes the updated `modelsDiscovery` object from disk; `[4]` clears `capturedOptions`, stores the updated object for `provider.id`, and deletes `draft.settings.modelsDiscovery`.
- **Deleted `modelsDiscovery` block**:
  `[3]` writes `provider.settings` without `modelsDiscovery`; `[4]` runs `capturedOptions.clear()`, sees `options === undefined` for that provider, and stores nothing. `configuredProviders()` then sees `undefined` in both `settings.modelsDiscovery` and `capturedOptions.get(id)`, removing the provider from active discovery and clearing its injected models.

## Why Stale-Key ("Ghost Parameter") Resurrection Does Not Occur

In an earlier bug ([`opencode-v2-settings-merge-on-reload.md`](./opencode-v2-settings-merge-on-reload.md)), deleted `settings` keys resurrected across reloads because `controller.transform` (at position `[2]`, *before* `ConfigProviderPlugin`) passed cached `settings` into `editor.add(...)`, which `ConfigProviderPlugin` at `[3]` then additively merged via `Provider.mergeOverlay`.

PR #279 avoids that feedback loop completely:

1. **Position `[2]` (`controller.transform`) still never writes `settings`.**
2. **Position `[4]` (`registerDiscoveryFilter`) is strictly unidirectional**: it runs *after* `[3]`, starts every rebuild with `capturedOptions.clear()`, only reads and deletes `draft.settings?.modelsDiscovery`, and never writes `capturedOptions` back into `draft.settings`.
3. **Timing note on `config.updated`**: When `opencode.json` is edited on disk, `ConfigEntryObserver`'s asynchronous file read and the plugin's `ctx.event.subscribe` handler run concurrently. If the plugin's `reload()` runs slightly before `ConfigEntryObserver` finishes reading the updated file, one intermediate replay can observe the previous `loaded.entries` before `ConfigEntryObserver`'s own `reload()` immediately rebuilds state with the new disk contents and clears `capturedOptions`. The settled state matches `opencode.json` with no stale keys retained.

## Verification Matrix (`OpenCode v2.6.0`)

Verified in an isolated Linux x64 OpenCode `v2.6.0` environment against a local loopback mock OpenAI server:

| Scenario | `v2.5.0` (Before) | With PR #279 (After) |
|---|---|---|
| Chat Completions (`@opencode/ai/providers/openai-compatible`) with `service_tier` + `modelsDiscovery` | ❌ Request body includes `modelsDiscovery` (`HTTP 400`) | ✅ `modelsDiscovery` omitted; `service_tier` preserved; request succeeds |
| OpenAI Responses (`@opencode/ai/providers/openai`) with `modelsDiscovery` | ❌ Request body includes `modelsDiscovery` (`HTTP 400`) | ✅ `modelsDiscovery` omitted; request succeeds |
| Static model with `modelsDiscovery: { enabled: false }` | ❌ Request body includes `modelsDiscovery` (`HTTP 400`) | ✅ `modelsDiscovery` omitted; no `/v1/models` fetch; request succeeds |
| Hot-reload (`opencode reload`) changing `modelsDiscovery.endpoint` | ❌ New models discovered, but chat request still includes `modelsDiscovery` | ✅ New endpoint queried; chat request omits `modelsDiscovery` |
| Hot-reload deleting sub-keys (`endpoint`, `smartModelName`) inside `modelsDiscovery` | — | ✅ Reverts immediately to defaults (`/v1/models`); no stale sub-keys |
| Hot-reload deleting `modelsDiscovery` and `service_tier` completely | — | ✅ Injected models cleared; static model requests contain neither deleted key |
| Adding `modelsDiscovery` via hot-reload after starting without any discovery config | — | ✅ Late filter registration activates; models discovered and `modelsDiscovery` omitted from requests |
