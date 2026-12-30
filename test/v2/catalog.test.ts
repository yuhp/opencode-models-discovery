import { describe, expect, it, vi } from "vitest"
import { createProviderController, type Inventory } from "../../src/v2/catalog.js"

function inventory(modelID = "spike-model"): Inventory {
  return new Map([["local", new Map([[modelID, {
    id: modelID,
    modelID,
    name: "Spike model",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 32_768, output: 8_192 },
  }]])]])
}

function provider(id = "local") {
  return {
    id,
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: "http://127.0.0.1:1234/v1" },
  }
}

describe("V2 provider controller", () => {
  it("registers a zero-model provider and replays replacement inventory", async () => {
    const reload = vi.fn().mockResolvedValue(undefined)
    const added: Array<{ info: Record<string, unknown>; models: unknown[] }> = []
    const controller = createProviderController(
      { provider: { reload } } as never,
      [provider()],
      (id) => `integration.${id}`,
    )
    const editor = {
      get: vi.fn().mockReturnValue(undefined),
      add: vi.fn((definition) => added.push(definition)),
      update: vi.fn(),
      models: { set: vi.fn() },
    }

    controller.transform(editor as never)
    expect(added[0]?.models).toEqual([])
    expect(added[0]?.info.settings).toBeUndefined()

    await controller.replaceInventory(inventory())
    await controller.replaceInventory(inventory("replacement-model"))

    expect(reload).toHaveBeenCalledTimes(2)
    expect(controller.status()).toEqual({ providers: 1, models: 1 })
  })

  it("reloads for an emptied inventory but not for one that stays empty", async () => {
    const reload = vi.fn().mockResolvedValue(undefined)
    const controller = createProviderController({ provider: { reload } } as never, [provider()], (id) => id)

    await controller.replaceInventory(new Map())
    expect(reload).not.toHaveBeenCalled()

    await controller.replaceInventory(inventory())
    await controller.replaceInventory(new Map())
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it("omits provider settings in editor.add to prevent stale settings resurrection on config reload", () => {
    const added: Array<{ info: Record<string, unknown>; models: unknown[] }> = []
    const controller = createProviderController(
      { provider: { reload: vi.fn() } } as never,
      [provider("test-provider")],
      (id) => `integration.${id}`,
    )
    const editor = {
      get: vi.fn().mockReturnValue(undefined),
      add: vi.fn((definition) => added.push(definition)),
      update: vi.fn(),
      models: { set: vi.fn() },
    }

    controller.transform(editor as never)
    expect(added).toHaveLength(1)
    expect(added[0]?.info.id).toBe("test-provider")
    expect(added[0]?.info.settings).toBeUndefined()
  })

  describe("pruneMissing", () => {
    function run(pruneMissing: boolean) {
      const set = vi.fn()
      const kept = { id: "both", modelID: "both" }
      const stale = { id: "stale", modelID: "stale" }
      const controller = createProviderController(
        { provider: { reload: vi.fn() } } as never,
        [{ ...provider(), pruneMissing }],
        (id) => `integration.${id}`,
      )
      const editor = {
        get: vi.fn().mockReturnValue({
          provider: { id: "local" },
          models: new Map([["both", kept], ["stale", stale]]),
        }),
        add: vi.fn(),
        update: vi.fn(),
        models: { set },
      }
      return { controller, editor, set, kept, stale }
    }

    function discovered(...ids: string[]): Inventory {
      const models = inventory(ids[0]).get("local")!
      for (const id of ids.slice(1)) models.set(id, { ...models.get(ids[0])!, id, modelID: id })
      return new Map([["local", models]])
    }

    it("removes source models the provider no longer lists and keeps source metadata for the rest", async () => {
      const { controller, editor, set, kept } = run(true)
      await controller.replaceInventory(discovered("both", "new"))
      controller.transform(editor as never)
      expect(set).toHaveBeenCalledWith("local", [kept, expect.objectContaining({ modelID: "new" })])
    })

    it("keeps a source model whose modelID is listed under a different catalog id", async () => {
      const set = vi.fn()
      const alias = { id: "alias", modelID: "listed" }
      const hidden = { id: "other", modelID: "hidden" }
      const controller = createProviderController(
        { provider: { reload: vi.fn() } } as never,
        [{ ...provider(), pruneMissing: true }],
        (id) => `integration.${id}`,
      )
      const editor = {
        get: vi.fn().mockReturnValue({ provider: { id: "local" }, models: new Map([["alias", alias], ["other", hidden]]) }),
        add: vi.fn(),
        update: vi.fn(),
        models: { set },
      }
      await controller.replaceInventory(discovered("listed"))
      controller.transform(editor as never)
      const ids = set.mock.calls[0]![1].map((model: { id: string }) => model.id)
      expect(ids).toContain("alias")
      expect(ids).not.toContain("other")
    })

    it("keeps source models when the option is off", async () => {
      const { controller, editor, set, kept, stale } = run(false)
      await controller.replaceInventory(discovered("both"))
      controller.transform(editor as never)
      expect(set).toHaveBeenCalledWith("local", [kept, stale])
    })

    it("does not prune when the inventory is empty, as after a failed first request", async () => {
      const { controller, editor, set, kept, stale } = run(true)
      await controller.replaceInventory(new Map([["local", new Map()]]))
      controller.transform(editor as never)
      expect(set).toHaveBeenCalledWith("local", [kept, stale])
    })
  })

  it("preserves existing source models when adding discovered models", async () => {
    const set = vi.fn()
    const existing = { modelID: "explicit-model" }
    const controller = createProviderController(
      { provider: { reload: vi.fn() } } as never,
      [provider()],
      (id) => `integration.${id}`,
    )
    const editor = {
      get: vi.fn().mockReturnValue({
        provider: { id: "local" },
        models: new Map([["explicit-model", existing]]),
      }),
      add: vi.fn(),
      update: vi.fn(),
      models: { set },
    }

    await controller.replaceInventory(inventory("discovered-model"))
    controller.transform(editor as never)

    expect(set).toHaveBeenCalledWith("local", [existing, expect.objectContaining({ modelID: "discovered-model" })])
  })

  it("preserves explicit provider settings and disabled activation", async () => {
    const controller = createProviderController(
      { provider: { reload: vi.fn() } } as never,
      [provider()],
      (id) => `integration.${id}`,
    )
    const editor = {
      get: vi.fn().mockReturnValue({
        provider: {
          id: "local",
          settings: { baseURL: "http://explicit.example/v1", apiKey: "example-explicit-key" },
          integrationID: "explicit.integration",
          activation: "disabled",
        },
        models: new Map(),
      }),
      add: vi.fn(),
      update: vi.fn(),
      models: { set: vi.fn() },
    }

    controller.transform(editor as never)

    expect(editor.update).not.toHaveBeenCalled()
    expect(editor.add).not.toHaveBeenCalled()
    expect(editor.models.set).not.toHaveBeenCalled()
  })

  it("deduplicates discovered models by catalog id rather than modelID", async () => {
    const set = vi.fn()
    const controller = createProviderController(
      { provider: { reload: vi.fn() } } as never,
      [provider()],
      (id) => `integration.${id}`,
    )
    const editor = {
      get: vi.fn().mockReturnValue({
        models: new Map([["explicit-key", { id: "same-id", modelID: "explicit-alias" }]]),
      }),
      add: vi.fn(),
      update: vi.fn(),
      models: { set },
    }

    await controller.replaceInventory(inventory("same-id"))
    controller.transform(editor as never)

    expect(set).toHaveBeenCalledWith("local", [{ id: "same-id", modelID: "explicit-alias" }])
  })

  it("binds missing integrationID and authorization headers to existing provider in editor", async () => {
    const update = vi.fn((_id, fn) => {
      const draft = { headers: {} as Record<string, string> }
      fn(draft)
      expect(draft).toMatchObject({
        integrationID: "integration.local",
        headers: { authorization: "Bearer sk-test-resolved" },
      })
    })

    const controller = createProviderController(
      { provider: { reload: vi.fn() } } as never,
      [{ ...provider(), apiKey: "sk-test-resolved" }],
      (id) => `integration.${id}`,
    )
    const editor = {
      get: vi.fn().mockReturnValue({
        provider: { id: "local" }, // missing integrationID
        models: new Map(),
      }),
      add: vi.fn(),
      update,
      models: { set: vi.fn() },
    }

    controller.transform(editor as never)
    expect(update).toHaveBeenCalledTimes(1)
  })

  it("removes injected authorization header when credentials are removed", async () => {
    let updatedDraft: Record<string, unknown> | undefined
    const update = vi.fn((_id, fn) => {
      const draft = {
        headers: { authorization: "Bearer old-key", "custom-header": "keep" } as Record<string, string>,
      }
      fn(draft)
      updatedDraft = draft
    })

    const controller = createProviderController(
      { provider: { reload: vi.fn() } } as never,
      [{ ...provider(), apiKey: undefined }],
      (id) => `integration.${id}`,
    )
    const editor = {
      get: vi.fn().mockReturnValue({
        provider: {
          id: "local",
          integrationID: "integration.local",
          headers: { authorization: "Bearer old-key", "custom-header": "keep" },
        },
        models: new Map(),
      }),
      add: vi.fn(),
      update,
      models: { set: vi.fn() },
    }

    controller.transform(editor as never)
    expect(update).toHaveBeenCalledTimes(1)
    expect(updatedDraft?.headers).toEqual({ "custom-header": "keep" })
  })

  it("does not inject integrationID or authorization headers for identity-backed providers", () => {
    const update = vi.fn()
    const controller = createProviderController(
      { provider: { reload: vi.fn() } } as never,
      [{ ...provider(), identity: "company-okta", apiKey: "ephemeral-oidc-jwt" }],
      (id) => `integration.${id}`,
    )
    const editor = {
      get: vi.fn().mockReturnValue({
        provider: {
          id: "local",
          experimental: { identity: "company-okta" },
          headers: {},
        },
        models: new Map(),
      }),
      add: vi.fn(),
      update,
      models: { set: vi.fn() },
    }

    controller.transform(editor as never)
    expect(update).not.toHaveBeenCalled()
  })
})
