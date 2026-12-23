# MartLLM Configuration Example

MartLLM was called UberLLM until November 2026. It is the same service, and accounts and API keys didn't change. This example uses the primary OpenCode v2 configuration shape. For legacy OpenCode v1, adapt it using the [migration guide](../migrate-v1-to-v2.md).

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by [MartLLM](https://martllm.com/?ref=agent:opencode-models-discovery).

## Example

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-models-discovery@2.6.1"
  ],
  "providers": {
    "martllm": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://api.martllm.com/v1",
        // Optional: omit if managing credentials interactively via OpenCode '/connect'
        "apiKey": "{env:MARTLLM_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "openrouter"
        }
      }
    }
  }
}
```

## Notes

- Configure credentials with OpenCode `/connect` when possible, or set `MARTLLM_API_KEY` in local private configuration (keys are created at https://martllm.com/signup?ref=agent:opencode-models-discovery&next=/dashboard/keys). Never commit credentials.
- A config written for the old name keeps working: a `uberllm` provider id with `baseURL` `https://api.uberllm.dev/v1` still answers, with the same keys.
- This uses the plugin's standard `/v1/models` discovery path, which resolves to `https://api.martllm.com/v1/models`. That endpoint lists chat models only and answers without a key. Image, video and music models aren't returned there.
- The `/v1/models` response carries OpenRouter-style inline fields (`context_length`, `top_provider.max_completion_tokens`, `architecture` modalities, `supported_parameters`, `pricing`). With `modelInfoFormat: "openrouter"`, the plugin fills limits, modalities, tool-call support and cost from that same response, with no extra request. Remove it if you don't want the plugin to set per-model costs.
- The example intentionally declares no static model list or filters. The models you get depend on the current API response.
- Verify the current API base URL, model availability, pricing, terms of service, data handling, and regional availability before use.
