import "./isolated-home.js"
import assert from "node:assert/strict"
import { statSync } from "node:fs"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { ProviderConfigService } from "../llm/providers.js"
import { llmPlugin } from "../llm/service.js"
import { agentStateDir } from "../session/storage-path.js"
import { SubagentService } from "../subagents/service.js"

const cleanEnv: NodeJS.ProcessEnv = {
  MINI_AGENT_HOME: process.env.MINI_AGENT_HOME,
}
const originalFetch = globalThis.fetch

try {
  // 1. Boots cleanly even with zero API keys configured
  const ctx1 = new Context()
  await ctx1.plugin(llmPlugin)
  await ctx1.plugin(ProviderConfigService, { env: cleanEnv })
  await ctx1.plugin(SubagentService)
  const runtime1 = await installAgentRuntime(ctx1, { provider: ctx1.providers.activeProvider })

  assert.equal(ctx1.providers.activeProvider, "qwen")
  assert.equal(ctx1.providers.getProvider("qwen").hasApiKey, false)
  assert.equal(ctx1.providers.getProvider("qwen").model, "")

  // Cannot fetch or set model before configuring provider API key
  await assert.rejects(
    () => ctx1.providers.fetchModels("qwen"),
    /Run \/provider/,
  )
  assert.throws(
    () => ctx1.providers.setModel("qwen-plus", "qwen"),
    /Run \/provider/,
  )
  await assert.rejects(
    () => ctx1.llm.request("qwen", [{ role: "user", text: "hi" }], []),
    /Run \/provider/,
  )

  // 2. Configure API key -> still requires selecting a model before chatting
  const ds = ctx1.providers.setApiKey("deepseek", "sk-test-deepseek-9999")
  assert.equal(ds.hasApiKey, true)
  assert.equal(ds.maskedApiKey, "sk-t****9999")

  ctx1.providers.selectProvider("deepseek")
  runtime1.context.agent.setProvider("deepseek")
  await assert.rejects(
    () => ctx1.llm.request("deepseek", [{ role: "user", text: "hi" }], []),
    /Run \/model/,
  )

  // 3. fetchModels() fetches live model list from GET <baseUrl>/models
  let fetchedUrl = ""
  let fetchedAuth = ""
  globalThis.fetch = async (url, init) => {
    fetchedUrl = String(url)
    fetchedAuth = (init?.headers as Record<string, string>)?.authorization ?? ""
    return new Response(JSON.stringify({
      object: "list",
      data: [
        { id: "deepseek-reasoner" },
        { id: "deepseek-chat" },
        { id: "deepseek-chat" },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const models = await ctx1.providers.fetchModels("deepseek")
  assert.equal(fetchedUrl, "https://api.deepseek.com/v1/models")
  assert.equal(fetchedAuth, "Bearer sk-test-deepseek-9999")
  assert.deepEqual(models, ["deepseek-chat", "deepseek-reasoner"])

  // 4. Select model live & verify persistence with 0600 permissions
  ctx1.providers.setModel("deepseek-reasoner")
  assert.equal(ctx1.providers.activeProvider, "deepseek")
  assert.equal(runtime1.context.agent.options.provider, "deepseek")
  assert.equal(ctx1.llm.modelInfo("deepseek").model, "deepseek-reasoner")

  if (process.platform !== "win32") {
    const mode = statSync(join(agentStateDir(cleanEnv), "providers.json")).mode & 0o777
    assert.equal(mode, 0o600, `expected 0600 permissions on providers.json, got ${mode.toString(8)}`)
  }

  await runtime1.dispose()
  await ctx1.fiber.dispose()

  // 5. Restarting a fresh Context restores saved activeProvider, model, and API key
  const ctx2 = new Context()
  await ctx2.plugin(llmPlugin)
  await ctx2.plugin(ProviderConfigService, { env: cleanEnv })
  assert.equal(ctx2.providers.activeProvider, "deepseek")
  assert.equal(ctx2.providers.getProvider("deepseek").model, "deepseek-reasoner")
  assert.equal(ctx2.providers.getProvider("deepseek").hasApiKey, true)
  assert.equal(ctx2.llm.modelInfo("deepseek").model, "deepseek-reasoner")

  // 6. Clearing API key persists explicit empty key (does NOT fall back to env var)
  const envWithKey: NodeJS.ProcessEnv = {
    ...cleanEnv,
    DEEPSEEK_API_KEY: "sk-env-fallback-key",
  }
  const cleared = ctx2.providers.clearApiKey("deepseek")
  assert.equal(cleared.hasApiKey, false)
  assert.equal(cleared.maskedApiKey, "not set")
  await ctx2.fiber.dispose()

  const ctx3 = new Context()
  await ctx3.plugin(llmPlugin)
  await ctx3.plugin(ProviderConfigService, { env: envWithKey })
  assert.equal(ctx3.providers.getProvider("deepseek").hasApiKey, false)
  await assert.rejects(
    () => ctx3.providers.fetchModels("deepseek"),
    /Run \/provider/,
  )
  await ctx3.fiber.dispose()

  console.log("provider and live model fetching acceptance passed")
} finally {
  globalThis.fetch = originalFetch
}
