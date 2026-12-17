# Kunavo Configuration Example

Use this OpenCode v2 example to discover a small set of chat models from a mixed catalog. The separate provider ID `kunavo-discovery` keeps the example independent of OpenCode's built-in `kunavo` provider.

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by Kunavo. Verify the current API endpoint, model availability, pricing, terms of service, data handling, and regional availability before use.

## Example

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.5.0"],
  "providers": {
    "kunavo-discovery": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.kunavo.com/v1",
        "apiKey": "{env:KUNAVO_DEMO_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "models": {
            "includeBy": [
              { "field": "id", "equals": "gpt-5-5" },
              { "field": "id", "equals": "gpt-6-2-sol" }
            ]
          }
        }
      }
    }
  }
}
```

## Notes

- Set `KUNAVO_DEMO_KEY` locally. Discovery uses an authenticated `GET https://api.kunavo.com/v1/models`. Never commit credentials.
- The response can also contain image, video, and music models. Choose IDs from the [model catalog](https://kunavo.com/models) and check the nested field in the authenticated response. For Chat Completions, choose entries with `kunavo.endpoint` equal to `chat`.
- The plugin's [field rules](../configuration.md#model-filters) work on top-level fields only. A rule with `"field": "kunavo.endpoint"` would look for a literal key containing a dot and miss the nested value. Use one exact `id` rule per desired model. An ID absent from the response is not added.
- On OpenCode v2.6.0, list the models and run the selected model against the same running service. In a local test, a cold `opencode run --standalone` could return `Model unavailable` for a discovered-only ID. A separately started `opencode models --standalone` does not warm that private server.
- In a local test with OpenCode 2.6.1 and plugin 2.5.0, the chat request included `modelsDiscovery` even with `enabled: false` (see [#278](https://github.com/yuhp/opencode-models-discovery/issues/278)). If your endpoint rejects that field, remove `settings.modelsDiscovery` entirely, add `"models": {"gpt-5-5": {}, "gpt-6-2-sol": {}}` alongside `settings` under `kunavo-discovery`, and restart OpenCode. This static list skips discovery, so verify both IDs are available to your account.
