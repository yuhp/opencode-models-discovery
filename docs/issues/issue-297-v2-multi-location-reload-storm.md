# Issue #297: OpenCode V2 Multi-Location Startup Reload Storm

## Status

- Tracking issue: [#297](https://github.com/yuhp/opencode-models-discovery/issues/297) (Closed; reported with detailed measurements by `@NeuroCloud-Activate`)
- Primary fix PR: [#299](https://github.com/yuhp/opencode-models-discovery/pull/299) (`@kolinabir`, merged in `v2.7.0`)
- Follow-up hardening PR: [#300](https://github.com/yuhp/opencode-models-discovery/pull/300) (merged in `v2.7.0`)
- Upstream host baseline analyzed: OpenCode `v2.6.6`

## Problem Summary

When an OpenCode V2 server hosted many open project locations simultaneously (for example, 18 project locations alongside several MCP servers), `opencode-models-discovery` could saturate OpenCode's main thread for minutes after a server restart—even in locations where **no** provider had `modelsDiscovery` configured—causing API calls such as `/api/info` to time out.

## Root Cause Analysis (`OpenCode v2.6.6`)

1. **Cross-location event broadcast to external plugins (`packages/core/src/plugin.ts`, `packages/core/src/bus.ts`)**:
   - OpenCode runs one `setupV2(ctx)` plugin instance per active `Location` (`ctx.location`).
   - Inside `Bus.Service` (`packages/core/src/bus.ts`), `local(stream)` automatically filters events to the ambient `Location.Service` **only** when `Effect.serviceOption(Location.Service)` is `Some`.
   - However, `Plugin.load` (`packages/core/src/plugin.ts`) intentionally strips internal Effect services—including `Location.Service`—from a plugin's execution context (`Effect.updateContext` retains only `Scope`, `Logger`, `MinimumLogLevel`, and `Tracer`). As a result, `Effect.serviceOption(Location.Service)` inside `host.event.subscribe` resolves to `None`, delivering **every location's events** (`integration.updated`, `config.updated`, `provider.updated`, `plugin.updated`, plus high-frequency session/filesystem events when `types` is omitted) to **every** location's plugin instance ($O(N^2)$ amplification across $N$ locations).
   - Previously, `setupV2`'s `for await (const event of ctx.event.subscribe(...))` loop neither passed `types` nor compared `event.location` against `ctx.location`. In an 18-location server emitting 126 `integration.updated` events during MCP startup, 2,142 cross-location deliveries triggered full discovery refreshes in unrelated locations.

2. **3× redundant `ctx.provider.reload()` per event when no discovery providers are configured**:
   Each `config.updated` or `integration.updated` event ran `refreshFromCurrentConfig(undefined, true)`, which triggered up to three full provider catalog rebuilds in a location without `modelsDiscovery`:
   1. `if (reloadProviderConfig) await ctx.provider.reload()` before listing providers;
   2. the fallback `await ctx.provider.reload()` inside `configuredProviders()` whenever `configured.providers.length === 0 && !configured.hasDiscoverySettings`;
   3. `await ctx.provider.reload()` inside `controller.replaceInventory(new Map())`, even when replacing an empty inventory with an empty inventory.

3. **Unfiltered event stream & 10× startup retry fallback reloads**:
   - Calling `ctx.event.subscribe({ signal })` without `types` subscribed to `pubsub.live` rather than `pubsub.typed`, waking the plugin fiber and running Effect schema encoding (`encodeOpenCodeEvent` in `@opencode/plugin`'s Promise adapter) for every `session.text.delta`, `filesystem.changed`, and `pty.*` event across all open locations.
   - When a location had no discovery providers (`providers.length === 0`)—or had `modelsDiscovery: { enabled: false }` already stripped into `capturedOptions`—the 10 × 250 ms startup retry loop invoked `refreshFromCurrentConfig()` without `skipFallbackReload`, executing 10 additional `ctx.provider.reload()` calls per location during the first 2.5 seconds of startup.

## Fix Architecture

### 1. Location-Scoped Event Filtering (PR #299)

At the top of the `ctx.event.subscribe` loop in `src/v2/index.ts`, events carrying a `location` (`Location.Ref`) are matched against `ctx.location` (`Location.Info`) using the exact comparison from OpenCode's `PluginHost.isCurrentLocation` (`packages/core/src/plugin/host.ts`) and `Bus.local` (`packages/core/src/bus.ts`):

```ts
const origin: { readonly directory: string; readonly workspaceID?: string } | undefined = event.location
if (
  origin && ctx.location &&
  (origin.directory !== ctx.location.directory || origin.workspaceID !== ctx.location.workspaceID)
) continue
```

- Events from another `directory` or another `workspaceID` in the same directory are ignored immediately with zero reloads.
- Global events published with `{ global: true }` in OpenCode Core (`credential.updated` and `credential.switched` in `packages/core/src/credential.ts`) omit `event.location` (`origin === undefined`) and continue to refresh all locations.
- Edits to global `opencode.json` are watched independently by each location's `Config.Service`, which publishes one `config.updated` per location (`location = that location`), reducing global config updates from $N \times N$ refreshes to $N$.

### 2. Eliminating Redundant `ctx.provider.reload()` Calls (PR #299 + Hardening)

- **Empty-to-empty inventory no-op (`src/v2/catalog.ts`)**: `controller.replaceInventory(next)` returns immediately without calling `ctx.provider.reload()` when `next.size === 0 && inventory.size === 0`. Transitioning from a non-empty inventory to an empty one (`inventory.size > 0 && next.size === 0`) still reloads to clear removed models.
- **No double reload after `reloadProviderConfig` (`src/v2/index.ts`)**: When `refreshFromCurrentConfig` has just called `await ctx.provider.reload()`, `configuredProviders` skips its fallback reload (`skipFallbackReload = true`).
- **Zero-reload startup polling & disabled-discovery awareness (`src/v2/index.ts`)**:
  - Once `capturedOptions.size > 0` (meaning `modelsDiscovery` was already seen and stripped, including `{ enabled: false }`), `configuredProviders` skips fallback reloads on read-only RPCs (`status`, `cacheInspect`, `cacheClear`) and skips starting the 10 × 250 ms startup poll.
  - When `providers.length === 0 && capturedOptions.size === 0`, the 10 × 250 ms startup poll checks `ctx.provider.list()` passively with `{ skipFallbackReload: true }`, breaking immediately if `abort.signal.aborted`, `providers.length > 0`, or `capturedOptions.size > 0`, and reloading the catalog only if late-appearing discovery models are actually found.

### 3. Bus-Level Event Type Subscription Filtering (`src/v2/index.ts`)

`ctx.event.subscribe` now passes explicit `types`:

```ts
const DISCOVERY_EVENT_TYPES = [
  "config.updated",
  "credential.updated",
  "credential.switched",
  "integration.updated",
  "provider.updated",
  "plugin.updated",
] as const
```

On OpenCode `2.5+` / `2.6+` (`PluginHost.makeFactory` and `@opencode/client` `SharedEvents`), this registers exclusively on `pubsub.typed` for those six lifecycle events instead of `pubsub.live`, avoiding fiber wakeups and JSON/Schema encoding on streaming session and filesystem events.

## Verification Summary

| Scenario (18 locations) | Before (`<= v2.7.0-rc.1`) | After (`#299` + Hardening) |
|---|---|---|
| 18 `integration.updated` events from another location (no discovery configured) | 54 `provider.reload()` calls per location | `0` `provider.reload()` calls |
| 18 `integration.updated` events from another location (discovery configured) | 36 `provider.reload()` calls + 18 `/v1/models` fetches | `0` `provider.reload()` calls, `0` fetches |
| 18 `integration.updated` events from own location (no discovery configured) | 54 `provider.reload()` calls | `18` `provider.reload()` calls (1 per own-location event) |
| Startup + 2.5 s retry window in a location with no discovery configured | 11 `provider.reload()` calls per location (198 across 18 locations) | `1` initial `provider.reload()` call per location (`0` during retry polls) |
| Startup + read-only RPCs when `modelsDiscovery: { enabled: false }` | 10+ `provider.reload()` calls | `0` fallback `provider.reload()` calls |
| Streaming `session.text.delta` / `filesystem.changed` bus traffic | Delivered & decoded on `pubsub.live` | Filtered at `pubsub.typed` via `subscribe({ types })` |
