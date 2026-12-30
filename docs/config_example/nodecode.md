# Nodecode Configuration Example

Use this OpenCode v2 example to discover the Cyber v1 coding model from Nodecode's OpenAI-compatible API. For legacy OpenCode v1, adapt it using the [migration guide](../migrate-v1-to-v2.md).

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by [Nodecode](https://nodecode.ai/cyber). Verify the current API endpoint, model availability, pricing, terms of service, data handling, and regional availability before use.

## Example

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.7.0"],
  "providers": {
    "nodecode": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.nodecode.ai/v1",
        "apiKey": "{env:NODECODE_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "models.dev",
          "models": {
            "includeBy": [{ "field": "id", "equals": "nodecode-cyber-v1" }]
          }
        }
      }
    }
  }
}
```

## Notes

- Set `NODECODE_API_KEY` locally (keys are created at https://nodecode.ai/account/keys), or leave out `apiKey` and use `/connect`. Never commit credentials.
- Discovery uses the standard `GET https://api.nodecode.ai/v1/models`, which also answers without a key. Inference requests need one.
- The list also contains a classifier and an image model. The [field rule](../configuration.md#model-filters) keeps the coding model.
- Each entry carries `context_length` and `max_output_tokens`. With `modelInfoFormat: "models.dev"` the plugin uses those for the limits.
- Keep `nodecode` as the provider id. OpenCode's built-in catalog has a provider with that id, and it supplies the prices, image input, and `low`, `high`, and `max` reasoning variants. Under another id the model has none of these.
- On OpenCode v2.6.0 and newer, use `opencode-models-discovery@2.6.0` or later so `settings.modelsDiscovery` is stripped before OpenCode forwards provider settings into Chat Completions requests (see [#278](https://github.com/yuhp/opencode-models-discovery/issues/278)).
