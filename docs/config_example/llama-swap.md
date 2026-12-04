# llama-swap Configuration Example

This example uses the primary OpenCode v2 configuration shape. For legacy OpenCode v1, adapt using the [migration guide](../migrate-v1-to-v2.md).

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by llama-swap or the model providers listed here.

## Overview

llama-swap passes each model's `metadata` block through to its `/v1/models` response, unchanged, under `meta.llamaswap`. Declare `metadata.reasoning` in the llama-swap config to make reasoning efforts a single source of truth. OpenCode then discovers the efforts automatically. You do not need manual `variants` blocks in `opencode.json`.

## llama-swap Config

Add a `metadata` block to a model in the llama-swap `config.yaml`:

```yaml
models:
  "qwen4-35b-a3b":
    cmd: >
      llama-server -hf unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL
      --alias qwen4-35b-a3b --ctx-size 229376 ...
    capabilities:
      in: [text, image]
      out: [text]
      tools: true
      context: 229376

    # Passed through verbatim in /v1/models for discovery clients.
    metadata:
      reasoning:
        supported: true
        efforts: [low, high, xhigh]
        default: high
```

Notes on the fields:

- `efforts` lists the levels the chat template accepts. The plugin builds one variant per level.
- `default` records the template's default level. llama-swap serves it for reference. The plugin does not send it. The server applies the default when no variant is selected.
- Set `supported: false` to mark a model as not supporting reasoning. The plugin suppresses generated variants for that model.

## OpenCode Config

Point the provider at the llama-swap proxy and enable discovery:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-models-discovery@2.4.0"
  ],
  "providers": {
    "llama-swap": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1",
        "modelsDiscovery": {
          "enabled": true,
          "modelInfoFormat": "llama-swap"
        }
      }
    }
  }
}
```

## Resulting `/v1/models` Entry

llama-swap serves the metadata under `meta.llamaswap`:

```json
{
  "id": "qwen4-35b-a3b",
  "object": "model",
  "context_length": 262144,
  "meta": {
    "llamaswap": {
      "type": "model",
      "reasoning": {
        "supported": true,
        "efforts": ["low", "high", "xhigh"],
        "default": "high"
      }
    }
  }
}
```

## Discovery Output

The plugin maps the block to reasoning variants:

```json
{
  "reasoning": true,
  "variants": {
    "low": { "reasoningEffort": "low" },
    "high": { "reasoningEffort": "high" },
    "xhigh": { "reasoningEffort": "xhigh" }
  }
}
```

Selecting a variant sends the chosen level as `reasoningEffort` on each request. llama-swap applies it through the chat template.

## Aliases

llama-swap lists each alias as a separate model entry. Aliases inherit the base model's `metadata` block. Discovery therefore shows the alias as a reasoning model with the same variants. This is expected. Each alias is a distinct model ID on the server.

## Non-reasoning Models

A model without a `metadata.reasoning` block produces no variants. The plugin leaves the reasoning field unset. The mapper's generated `low`/`medium`/`high` fallback applies only when another signal marks the model as reasoning (for example `supports_reasoning` or `capabilities.reasoning` in the raw model entry).
