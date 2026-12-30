# NexRoute Configuration Example

Use this OpenCode v2 example to discover chat models from NexRoute, an OpenAI-compatible API gateway that serves open-weight text, image, speech-to-text, and embedding models under plain model IDs (for example `gpt-oss-120b`). The example's field filter keeps the chat models. For legacy OpenCode v1, adapt it using the [migration guide](../migrate-v1-to-v2.md).

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by [NexRoute](https://nexroute.run). Verify the current API endpoint, model availability, pricing, terms of service, data handling, and regional availability before use.

## Example

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.7.0"],
  "providers": {
    "nexroute": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://nexroute.run/v1",
        "apiKey": "{env:NEXROUTE_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "models": {
            "includeBy": [{ "field": "type", "equals": "chat" }]
          }
        }
      }
    }
  }
}
```

## Notes

- Set `NEXROUTE_API_KEY` locally (keys are created in the dashboard at https://nexroute.run), or leave out `apiKey` and use `/connect`. Never commit credentials.
- Discovery uses the standard `GET https://nexroute.run/v1/models`, which also answers without a key. Inference requests need one.
- The list is a mixed catalog of 27 models. Each entry has a top-level `type` (`chat`, `embedding`, `audio`, `image`), so one [field rule](../configuration.md#model-filters) keeps the 11 chat models. A new chat model appears at the next refresh. To keep a shorter list, replace the rule with one exact `id` rule per model.
- The example sets no `modelInfoFormat`: the list's inline `pricing` object is not one of the supported metadata formats, so a model without another metadata source keeps the plugin's defaults for limits and cost. Check them against the model, and set limits by hand if you need exact ones.
- The catalog also lists FLUX image models, Whisper transcription models, and embedding models. They are not chat models and are left out by the filter.
- On OpenCode v2.6.0 and newer, use `opencode-models-discovery@2.6.0` or later so `settings.modelsDiscovery` is stripped before OpenCode forwards provider settings into Chat Completions requests (see [#278](https://github.com/yuhp/opencode-models-discovery/issues/278)).
