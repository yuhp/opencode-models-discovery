# Hopscotch Configuration Example

Use this OpenCode v2 example to discover chat models from Hopscotch, an OpenAI-compatible LLM router whose model IDs are pinned `provider/model` names (for example `z-ai/glm-5.3`).

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by [Hopscotch](https://hopscotchlabs.ai/). Verify the current API endpoint, model availability, pricing, terms of service, data handling, and regional availability before use.

## Example

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.6.1"],
  "providers": {
    "hopscotch": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.hopscotchlabs.ai/v1",
        "apiKey": "{env:HOPSCOTCH_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "models": {
            "includeBy": [
              { "field": "id", "equals": "z-ai/glm-5.3" },
              { "field": "id", "equals": "z-ai/glm-5.3-flash" }
            ]
          }
        }
      }
    }
  }
}
```

## Notes

- Set `HOPSCOTCH_API_KEY` locally (keys are created at https://platform.hopscotchlabs.ai/keys). Discovery uses an authenticated `GET https://api.hopscotchlabs.ai/v1/models`; without a key it returns 401. Never commit credentials.
- The response is a mixed catalog: besides chat models it lists embedding, image, video and audio models. The kind is only in the nested `uniblock.endpoint_families` field, and the plugin's [field rules](../configuration.md#model-filters) work on top-level fields only, so the example keeps one exact `id` rule per chat model. Add rules for other IDs whose `endpoint_families` include `chat_completions`. An ID absent from the response is not added.
- The example sets no `modelInfoFormat`: none of the built-in enrichers reads the nested `uniblock` metadata. In a local test the plugin still filled limits for `z-ai/glm-5.3` (context 200000, output 32000) from its default metadata. Check them against the model, and set limits per model in `providers.hopscotch.models` if they differ.
- `z-ai/glm-5.3` handled plain chat, streaming and tool calls in a local test. Other models behind the router may differ in which request parameters they accept.
- On OpenCode v2.6.0 and newer, use `opencode-models-discovery@2.6.0` or later so `settings.modelsDiscovery` is stripped before OpenCode forwards provider settings into Chat Completions requests (see [#278](https://github.com/yuhp/opencode-models-discovery/issues/278)).
