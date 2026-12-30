# Telnyx Configuration Example

Use this OpenCode v2 example to discover Telnyx-hosted chat models from the Telnyx OpenAI-compatible API. For legacy OpenCode v1, adapt it using the [migration guide](../migrate-v1-to-v2.md).

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by [Telnyx](https://telnyx.com/). Verify the current API endpoint, model availability, pricing, terms of service, data handling, and regional availability before use.

## Example

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.7.0"],
  "providers": {
    "telnyx": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.telnyx.com/v2/ai/openai",
        "apiKey": "{env:TELNYX_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/v2/ai/openai/models",
          "modelInfoFormat": "models.dev",
          "modelInfoAliases": {
            "MiniMaxAI/MiniMax-M3-MXFP8": "minimax/MiniMax-M3"
          },
          "models": {
            "includeBy": [{ "field": "owned_by", "equals": "Telnyx" }],
            "excludeBy": [
              { "field": "task", "equals": "speech-to-speech" },
              { "field": "id", "equals": "google/gemma-4-31B-it" }
            ]
          }
        }
      },
      "models": {
        "google/gemma-4-26B-A4B-it": { "capabilities": { "input": ["text"] } },
        "zai-org/GLM-5.3-Flash": { "capabilities": { "input": ["text", "image"] } }
      }
    }
  }
}
```

## Notes

- Set `TELNYX_API_KEY` locally. Discovery uses an authenticated `GET https://api.telnyx.com/v2/ai/openai/models`. Never commit credentials.
- `endpoint` is required. The plugin resolves it against the origin of `baseURL`, so the default `/v1/models` would miss the `/v2/ai/openai` path.
- The list also contains models from other vendors, which need your own vendor API key, and speech-to-speech models. The [field rules](../configuration.md#model-filters) keep the chat models that Telnyx hosts. `google/gemma-4-31B-it` is excluded because a Chat Completions request without a `service_tier` returns 400.
- Each entry carries `context_length`, and some carry `max_completion_tokens`. The plugin uses those first and takes what is missing from [models.dev](../configuration.md#modelsdev-metadata). The alias matches `MiniMaxAI/MiniMax-M3-MXFP8` to its models.dev entry.
- The two entries under `providers.telnyx.models` correct input types that models.dev lists and Telnyx rejected: images on `google/gemma-4-26B-A4B-it` and PDF files on `zai-org/GLM-5.3-Flash`.
- Some generated [reasoning variants](../configuration.md#modelsdev-metadata) do not work: Telnyx rejected `medium` on DeepSeek V4.1 Flash, Kimi K3, and Kimi K3.1 Pro, and `high` on `Qwen/Qwen3.8-27B`. Run those models without a variant, pick another one, or replace the list under `providers.telnyx.models`.
- On OpenCode v2.6.0 and newer, use `opencode-models-discovery@2.6.0` or later so `settings.modelsDiscovery` is stripped before OpenCode forwards provider settings into Chat Completions requests (see [#278](https://github.com/yuhp/opencode-models-discovery/issues/278)).
