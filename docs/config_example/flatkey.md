# Flatkey Configuration Example

Use this OpenCode v2 example to discover text models from Flatkey, an AI infrastructure platform with one API key for image (Nano Banana 3, GPT Image), video (Seedance, Kling, Wan) and text models. The example keeps the text models, which Flatkey serves through an OpenAI-compatible API under plain model IDs (for example `deepseek-v4-1-flash-1214`).

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by [Flatkey](https://docs.flatkey.ai). Verify the current API endpoint, model availability, pricing, terms of service, data handling, and regional availability before use.

## Example

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.7.0"],
  "providers": {
    "flatkey": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://router.flatkey.ai/v1",
        "apiKey": "{env:FLATKEY_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "models.dev",
          "modelInfoAliases": {
            "deepseek-v4-1-flash": "deepseek/deepseek-v4.1-flash",
            "deepseek-v4-1-flash-1017": "deepseek/deepseek-v4.1-flash-1017",
            "deepseek-v4-1-flash-1214": "deepseek/deepseek-v4.1-flash-1214"
          },
          "models": {
            "includeBy": [{ "field": "type", "equals": "text" }],
            "excludeBy": [{ "field": "id", "match": "^typesafe/" }]
          }
        }
      }
    }
  }
}
```

## Notes

- Set `FLATKEY_API_KEY` locally (keys are created at https://console.flatkey.ai/keys), or leave out `apiKey` and use `/connect`. Discovery uses an authenticated `GET https://router.flatkey.ai/v1/models`; without a key it returns 401. Never commit credentials.
- The response is a mixed catalog of text, image, video, and audio models. Each entry has a top-level `type`, so one [field rule](../configuration.md#model-filters) keeps the text models. A new text model appears at the next refresh. To keep a shorter list, replace the rule with one exact `id` rule per model.
- `typesafe/jev-1.13` is excluded because it has its own decisions endpoint and rejects requests at `/v1/chat/completions`.
- Most text entries carry `context_length`, which the plugin uses first. They carry no output limit and no input types, so the example takes those from [models.dev](../configuration.md#modelsdev-metadata). The aliases are needed because Flatkey writes DeepSeek V4.1 Flash with a hyphen and models.dev with a dot. A model without a models.dev entry keeps the default for what is missing. Check it against the model, and set limits per model in `providers.flatkey.models` if they differ.
- On OpenCode v2.6.0 and newer, use `opencode-models-discovery@2.6.0` or later so `settings.modelsDiscovery` is stripped before OpenCode forwards provider settings into Chat Completions requests (see [#278](https://github.com/yuhp/opencode-models-discovery/issues/278)).
