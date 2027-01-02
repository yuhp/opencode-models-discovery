# Infron Configuration Example

Infron's catalog includes image, audio and video models alongside chat models. This OpenCode v2 example discovers two chat models by their full IDs and skips entries marked as deprecated or display-only.

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by [Infron](https://infron.ai/). Before use, verify the current API endpoint, model availability, pricing, terms of service, data handling and regional availability.

## Example

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.7.0"],
  "providers": {
    "infron": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://llm.onerouter.pro/v1",
        "apiKey": "{env:INFRON_API_KEY}",
        "modelsDiscovery": {
          "enabled": true,
          "models": {
            "includeBy": [
              { "field": "id", "equals": "deepseek/deepseek-v4-flash" },
              { "field": "id", "equals": "qwen/qwen3.6-plus" }
            ],
            "excludeBy": [
              { "field": "deprecated", "equals": true },
              { "field": "is_display_only", "equals": true }
            ]
          }
        }
      }
    }
  }
}
```

## Notes

- Set `INFRON_API_KEY` locally for [chat requests](https://infron.ai/docs/frameworks-and-integrations/openai-sdk). The [public model list](https://llm.onerouter.pro/v1/models) can be read without a key.
- To add another ID, check that `supported_endpoint_types` contains `openai` and both `input_modalities` and `output_modalities` contain `text`. For coding agents, check `supports_function_calling` and `supports_streaming` too.
- The [field rules](../configuration.md#model-filters) compare scalar values. They cannot check membership in those arrays. Add one `includeBy` rule per full `id`, including the vendor prefix. If an ID disappears from the catalog, the rule will no longer add it.
