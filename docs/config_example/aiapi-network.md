# AI API (aiapi.network) Configuration Example

Use this OpenCode v2 example to discover text models from AI API (aiapi.network), a hosted OpenAI-compatible API that serves models from several labs under plain model IDs (for example `glm-5.3-flash`). For legacy OpenCode v1, adapt it using the [migration guide](../migrate-v1-to-v2.md).

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by [AI API (aiapi.network)](https://docs.aiapi.network). Verify the current API endpoint, model availability, pricing, terms of service, data handling, and regional availability before use.

## Example

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.7.0"],
  "providers": {
    "aiapi-network": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.aiapi.network/v1",
        "apiKey": "{env:AI_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "models.dev",
          "models": {
            "includeBy": [{ "field": "type", "equals": "text" }]
          }
        }
      }
    }
  }
}
```

## Notes

- Set `AI_API_KEY` locally (keys are created at https://aiapi.network/keys), or leave out `apiKey` and use `/connect`. Discovery uses an authenticated `GET https://api.aiapi.network/v1/models`; without a key it returns 401. Never commit credentials.
- The response is a mixed catalog of text, image, video, audio, and embedding models. Each entry has a top-level `type`, so one [field rule](../configuration.md#model-filters) keeps the text models. To keep a shorter list, replace the rule with one exact `id` rule per model.
- Text entries carry `context_length`, and `max_output_tokens` where it is known. The plugin uses those first and takes what is missing, such as input types and tool support, from [models.dev](../configuration.md#modelsdev-metadata). A model without a models.dev entry keeps the default for what is missing. Check it against the model, and set it per model in `providers.aiapi-network.models` if it differs.
- On OpenCode v2.6.0 and newer, use `opencode-models-discovery@2.6.0` or later so `settings.modelsDiscovery` is stripped before OpenCode forwards provider settings into Chat Completions requests (see [#278](https://github.com/yuhp/opencode-models-discovery/issues/278)).
