import "./isolated-home.js"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { statSync } from "node:fs"
import { tmpdir } from "node:os"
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
const wsDir = await mkdtemp(join(tmpdir(), "mini-agent-provider-ws-"))
const legacyHome = await mkdtemp(join(tmpdir(), "mini-agent-legacy-home-"))

try {
  // 1. Boots cleanly with zero keys and ignores .env-style provider/key env vars
  const noisyEnv: NodeJS.ProcessEnv = {
    ...cleanEnv,
    MINI_AGENT_PROVIDER: "qwen",
    DEEPSEEK_API_KEY: "sk-env-should-be-ignored",
    DASHSCOPE_API_KEY: "sk-env-qwen-ignored",
  }
  const ctx1 = new Context()
  await ctx1.plugin(llmPlugin)
  await ctx1.plugin(ProviderConfigService, { env: noisyEnv })
  await ctx1.plugin(SubagentService)
  const runtime1 = await installAgentRuntime(ctx1, { provider: ctx1.providers.activeProvider })

  assert.equal(ctx1.providers.activeProvider, "qwen")
  assert.equal(ctx1.providers.effort, "high")
  assert.equal(ctx1.providers.getProvider("qwen").hasApiKey, false)
  assert.equal(ctx1.providers.getProvider("deepseek").hasApiKey, false)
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

  // 3. fetchModels() fetches live model list from GET <defaultBaseUrl>/models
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

  // 4. Select model & verify auth.json (0600, keys only) is separated from settings.json (no keys)
  ctx1.providers.setModel("deepseek-flash")
  assert.equal(ctx1.providers.getProvider("deepseek").contextWindow, 1_000_000)
  assert.equal(ctx1.llm.modelInfo("deepseek").contextWindow, 1_000_000)

  ctx1.providers.setModel("deepseek-reasoner")
  assert.equal(ctx1.providers.activeProvider, "deepseek")
  assert.equal(ctx1.llm.modelInfo("deepseek").model, "deepseek-reasoner")
  assert.equal(ctx1.providers.getProvider("deepseek").contextWindow, 131072)
  assert.equal(ctx1.llm.modelInfo("deepseek").contextWindow, 131072)

  const stateDir = agentStateDir(cleanEnv)
  const authPath = join(stateDir, "auth.json")
  const settingsPath = join(stateDir, "settings.json")
  if (process.platform !== "win32") {
    const mode = statSync(authPath).mode & 0o777
    assert.equal(mode, 0o600, `expected 0600 permissions on auth.json, got ${mode.toString(8)}`)
  }
  const settingsRaw = await readFile(settingsPath, "utf8")
  assert.ok(!settingsRaw.includes("sk-test-deepseek-9999"), "settings.json must never contain API keys")
  assert.ok(settingsRaw.includes("\"defaultProvider\": \"deepseek\""))
  assert.ok(settingsRaw.includes("\"deepseek-reasoner\""))

  // 5. Session-level model + effort persistence (session/model event) + restore without clobbering global default
  ctx1.providers.setEffort("max")
  assert.equal(ctx1.providers.effort, "max")
  ctx1.providers.setApiKey("qwen", "sk-test-qwen-1111")
  const sessionA = runtime1.context.sessions.create({ cwd: wsDir, name: "qwen-session" })
  runtime1.context.sessions.select(sessionA.sessionId)
  await sessionA.recordModel("qwen", "qwen-plus", "low")

  await runtime1.dispose()
  await ctx1.fiber.dispose()

  // 6. Restarting a fresh Context restores saved defaultProvider (deepseek) and defaultEffort (max)
  const ctx2 = new Context()
  await ctx2.plugin(llmPlugin)
  await ctx2.plugin(ProviderConfigService, { env: noisyEnv })
  await ctx2.plugin(SubagentService)
  const runtime2 = await installAgentRuntime(ctx2, { provider: ctx2.providers.activeProvider })

  assert.equal(ctx2.providers.activeProvider, "deepseek")
  assert.equal(ctx2.providers.effort, "max")
  assert.equal(ctx2.providers.getProvider("deepseek").model, "deepseek-reasoner")
  assert.equal(ctx2.llm.modelInfo("deepseek").model, "deepseek-reasoner")

  // Reopening sessionA restores qwen / qwen-plus / low WITHOUT overwriting global settings.json
  const reopenedA = await runtime2.context.sessions.open(sessionA.sessionId)
  assert.deepEqual(reopenedA.modelConfig(), { provider: "qwen", model: "qwen-plus", effort: "low" })
  const appliedA = ctx2.providers.applySessionModel(reopenedA.modelConfig())
  assert.equal(appliedA.restored, true)
  assert.equal(ctx2.providers.activeProvider, "qwen")
  assert.equal(ctx2.providers.effort, "low")
  assert.equal(ctx2.llm.modelInfo("qwen").model, "qwen-plus")

  // Creating a new session -> restoreDefault() goes right back to user's latest global default (deepseek / max)
  const restoredGlobal = ctx2.providers.restoreDefault()
  assert.equal(restoredGlobal.id, "deepseek")
  assert.equal(restoredGlobal.model, "deepseek-reasoner")
  assert.equal(restoredGlobal.effort, "max")

  // Clearing qwen key -> reopening sessionA falls back gracefully to deepseek instead of breaking
  ctx2.providers.clearApiKey("qwen")
  const fallbackA = ctx2.providers.applySessionModel(reopenedA.modelConfig())
  assert.equal(fallbackA.restored, false)
  assert.equal(fallbackA.status.id, "deepseek")
  assert.equal(fallbackA.status.model, "deepseek-reasoner")

  await runtime2.dispose()
  await ctx2.fiber.dispose()

  // 7. Automatic migration from legacy providers.json -> auth.json + settings.json
  await writeFile(
    join(legacyHome, "providers.json"),
    JSON.stringify({
      version: 1,
      activeProvider: "deepseek",
      providers: {
        deepseek: { apiKey: "sk-legacy-migrated-7777", model: "deepseek-chat" },
      },
    }),
    "utf8",
  )
  const ctxLegacy = new Context()
  await ctxLegacy.plugin(llmPlugin)
  await ctxLegacy.plugin(ProviderConfigService, { env: { MINI_AGENT_HOME: legacyHome } })
  assert.equal(ctxLegacy.providers.activeProvider, "deepseek")
  assert.equal(ctxLegacy.providers.getProvider("deepseek").hasApiKey, true)
  assert.equal(ctxLegacy.providers.getProvider("deepseek").model, "deepseek-chat")
  assert.ok((await readFile(join(legacyHome, "auth.json"), "utf8")).includes("sk-legacy-migrated-7777"))
  assert.ok((await readFile(join(legacyHome, "settings.json"), "utf8")).includes("deepseek-chat"))
  await ctxLegacy.fiber.dispose()

  console.log("provider auth/settings, session model memory, and migration acceptance passed")
} finally {
  globalThis.fetch = originalFetch
  await rm(wsDir, { recursive: true, force: true })
  await rm(legacyHome, { recursive: true, force: true })
}
