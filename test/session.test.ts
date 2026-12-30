import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import plugin from "../src/index.ts"

test("session dispatch succeeds on model switches and exposes only supported media arguments", async () => {
  const hooks = new Map<string, (event: unknown) => Effect.Effect<void>>()
  const models = [[], ["audio"], ["video"]].map((input, i) => ({
    providerID: "test", id: String(i), capabilities: { input },
  }))
  const astra = { providerID: "openai", id: "astra", package: "@opencode/ai/providers/openai/responses", capabilities: { input: ["audio"] } }
  const ctx = {
    location: { directory: ".", project: { directory: "." } },
    storage: { get: () => Effect.void, set: () => Effect.void },
    model: { list: () => Effect.succeed({ data: [...models, astra] }) },
    integration: { connection: {
      active: () => Effect.succeed({ type: "credential" }),
      resolve: () => Effect.succeed({ type: "oauth", methodID: "chatgpt-token-sharing" }),
    } },
    session: { hook: (name: string, fn: (event: unknown) => Effect.Effect<void>) => Effect.sync(() => { hooks.set(name, fn) }) },
    event: { subscribe: () => Stream.empty },
    tool: { transform: () => Effect.void },
  }
  await Effect.runPromise(Effect.scoped(plugin.effect(ctx as never)))
  for (const model of [...models, astra]) {
    const tools: Record<string, { description: string; input: object }> = {
      read: { description: "Read a file.", input: {} }, read_media: { description: "", input: {} },
    }
    await Effect.runPromise(hooks.get("context")!({ model, sessionID: "test", messages: [], system: [], tools }))
    const kind = model.capabilities.input[0]
    if (!kind || model === astra) expect(tools.read_media).toBeUndefined()
    else {
      expect(tools.read_media?.description).toContain(kind)
      expect(Object.keys((tools.read_media?.input as { properties: object }).properties)).toEqual(
        kind === "video" ? ["path", "start", "end"] : ["path"],
      )
    }
  }
})
