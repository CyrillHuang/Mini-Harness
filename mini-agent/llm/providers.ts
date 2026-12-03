import { chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { Service, type Context } from "@deepseek-ai/cordis"
import { readJsonSafeSync, writeJsonAtomicSync } from "../core/fs-atomic.js"
import { agentStateDir } from "../session/storage-path.js"
import { createLlmRequestError } from "./errors.js"
import {
  callOpenAICompatibleModel,
  createOpenAICompatibleAdapter,
  createOpenAICompatibleRequest,
  listOpenAICompatibleModels,
  type ReasoningEffort,
} from "./openai-compatible.js"
import type { Message } from "../types.js"
import type { LlmAdapter } from "./service.js"

export type { ReasoningEffort }
export type SupportedProviderId = "qwen" | "deepseek"

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["off", "low", "medium", "high", "max"]
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "high"

export function isReasoningEffort(value: string): value is ReasoningEffort {
  return value === "off" || value === "low" || value === "medium" || value === "high" || value === "max"
}

export type ProviderSpec = Readonly<{
  id: SupportedProviderId
  label: string
  defaultBaseUrl: string
  defaultContextWindow: number
  resolveContextWindow?: (model: string) => number
  baseUrlEnv: string
  apiKeyEnv: string
  modelEnv: string
  contextWindowEnv: string
  extraBody: (effort: ReasoningEffort) => Record<string, unknown>
}>

export const PROVIDER_SPECS: Readonly<Record<SupportedProviderId, ProviderSpec>> = {
  qwen: {
    id: "qwen",
    label: "Qwen (千问 / DashScope)",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultContextWindow: 131072,
    baseUrlEnv: "QWEN_BASE_URL",
    apiKeyEnv: "DASHSCOPE_API_KEY",
    modelEnv: "QWEN_MODEL",
    contextWindowEnv: "QWEN_CONTEXT_WINDOW",
    extraBody: (effort) => {
      if (effort === "off") return { enable_thinking: false }
      if (effort === "low") return { enable_thinking: true, thinking_budget: 2048 }
      if (effort === "medium") return { enable_thinking: true, thinking_budget: 4096 }
      if (effort === "high") return { enable_thinking: true, thinking_budget: 8192 }
      return { enable_thinking: true }
    },
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    defaultContextWindow: 131072,
    resolveContextWindow: (model) =>
      /^(deepseek-flash|deepseek-v4)/i.test(model.trim()) ? 1_000_000 : 131072,
    baseUrlEnv: "DEEPSEEK_BASE_URL",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    modelEnv: "DEEPSEEK_MODEL",
    contextWindowEnv: "DEEPSEEK_CONTEXT_WINDOW",
    extraBody: (effort) => {
      if (effort === "off") return { thinking: { type: "disabled" } }
      return {
        thinking: { type: "enabled" },
        reasoning_effort: effort,
      }
    },
  },
}

export const SUPPORTED_PROVIDER_IDS: readonly SupportedProviderId[] = ["qwen", "deepseek"]

export function isSupportedProvider(value: string): value is SupportedProviderId {
  return value === "qwen" || value === "deepseek"
}

export type ProviderStatus = Readonly<{
  id: SupportedProviderId
  label: string
  active: boolean
  model: string
  effort: ReasoningEffort
  baseUrl: string
  contextWindow: number
  hasApiKey: boolean
  maskedApiKey: string
}>

type AuthFile = {
  version: 1
  providers?: Partial<Record<SupportedProviderId, { apiKey?: string }>>
}

type SettingsFile = {
  version: 1
  defaultProvider?: SupportedProviderId
  defaultEffort?: ReasoningEffort
  models?: Partial<Record<SupportedProviderId, string>>
}

type LegacyProvidersFile = {
  version: 1
  activeProvider?: SupportedProviderId
  providers?: Partial<Record<SupportedProviderId, { apiKey?: string; model?: string }>>
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    providers: ProviderConfigService
  }
}

export type ProviderConfigOptions = {
  /** CLI 显式传入的临时提供商覆盖（不覆写全局 settings.json）。 */
  initialProvider?: SupportedProviderId
  /** CLI 显式传入的临时模型覆盖（不覆写全局 settings.json）。 */
  initialModel?: string
  /** 仅用于解析 agentStateDir（如测试隔离 MINI_AGENT_HOME）。 */
  env?: NodeJS.ProcessEnv
}

export type ApplySessionModelResult = Readonly<{
  restored: boolean
  status: ProviderStatus
}>

/**
 * 借鉴 Pi / DSH 的双文件配置设计（不依赖 .env）：
 * - <stateDir>/auth.json     (0600) 仅保存 API Key
 * - <stateDir>/settings.json 保存用户最新默认提供商与各家已选模型
 * - 支持按会话临时切换（persist: false），切回旧会话不会冲掉用户的全局最新偏好。
 */
export class ProviderConfigService extends Service {
  static inject = ["llm"]

  private readonly authFile: string
  private readonly settingsFile: string
  private readonly legacyFile: string
  private readonly auth: Partial<Record<SupportedProviderId, { apiKey: string }>> = {}
  private cliOverrideProvider?: SupportedProviderId
  private cliOverrideModel?: string
  private defaultProvider?: SupportedProviderId
  private defaultEffort: ReasoningEffort = DEFAULT_REASONING_EFFORT
  private _effort: ReasoningEffort = DEFAULT_REASONING_EFFORT
  private readonly defaultModels: Partial<Record<SupportedProviderId, string>> = {}
  private readonly runtimeModels: Partial<Record<SupportedProviderId, string>> = {}
  private _activeProvider: SupportedProviderId

  constructor(ctx: Context, options: ProviderConfigOptions = {}) {
    super(ctx, "providers")
    const stateDir = agentStateDir(options.env ?? process.env)
    this.authFile = join(stateDir, "auth.json")
    this.settingsFile = join(stateDir, "settings.json")
    this.legacyFile = join(stateDir, "providers.json")

    this.loadAll()

    this.cliOverrideProvider = options.initialProvider
    this.cliOverrideModel = options.initialModel?.trim() || undefined
    this._activeProvider = this.resolveDefaultProvider()
    if (this.cliOverrideModel) {
      this.runtimeModels[this._activeProvider] = this.cliOverrideModel
    }
    this._effort = this.defaultEffort

    ctx.effect(() => {
      const disposers = SUPPORTED_PROVIDER_IDS.map((id) => this.syncAdapter(id))
      return () => {
        for (const dispose of disposers.reverse()) dispose()
      }
    }, "provider adapter registrations")
  }

  get activeProvider(): SupportedProviderId {
    return this._activeProvider
  }

  get effort(): ReasoningEffort {
    return this._effort
  }

  listProviders(): ProviderStatus[] {
    return SUPPORTED_PROVIDER_IDS.map((id) => this.getProvider(id))
  }

  getProvider(id: SupportedProviderId): ProviderStatus {
    const spec = PROVIDER_SPECS[id]
    const resolved = this.resolveSettings(id)
    return {
      id,
      label: spec.label,
      active: id === this._activeProvider,
      model: resolved.model,
      effort: this._effort,
      baseUrl: resolved.baseUrl,
      contextWindow: resolved.contextWindow,
      hasApiKey: resolved.apiKey.length > 0,
      maskedApiKey: maskApiKey(resolved.apiKey),
    }
  }

  /** 切换当前提供商；默认同步写入 settings.json 作为用户最新默认配置。 */
  selectProvider(
    id: SupportedProviderId,
    options: { persist?: boolean } = {},
  ): ProviderStatus {
    const persist = options.persist ?? true
    this._activeProvider = id
    if (persist) {
      this.cliOverrideProvider = undefined
      this.defaultProvider = id
      this.persistSettings()
    }
    this.syncAdapter(id)
    return this.getProvider(id)
  }

  setApiKey(id: SupportedProviderId, apiKey: string): ProviderStatus {
    const trimmed = apiKey.trim()
    this.auth[id] = { apiKey: trimmed }
    this.syncAdapter(id)
    this.persistAuth()
    return this.getProvider(id)
  }

  /** 清除指定提供商的 API Key。 */
  clearApiKey(id: SupportedProviderId): ProviderStatus {
    return this.setApiKey(id, "")
  }

  /** 切换指定提供商的模型；默认同步写入 settings.json 作为用户最新默认配置。 */
  setModel(
    model: string,
    id: SupportedProviderId = this._activeProvider,
    options: { persist?: boolean } = {},
  ): ProviderStatus {
    const trimmed = model.trim()
    if (!trimmed) throw new Error("Model name must not be empty")
    const settings = this.resolveSettings(id)
    if (!settings.apiKey) {
      throw missingKeyError(id)
    }
    const persist = options.persist ?? true
    this.runtimeModels[id] = trimmed
    if (persist) {
      this.cliOverrideModel = undefined
      this.defaultModels[id] = trimmed
      this.persistSettings()
    }
    this.syncAdapter(id)
    return this.getProvider(id)
  }

  /** 切换思考强度（off / low / high / max）；默认同步写入 settings.json。 */
  setEffort(
    effort: ReasoningEffort,
    options: { persist?: boolean } = {},
  ): ProviderStatus {
    const persist = options.persist ?? true
    this._effort = effort
    if (persist) {
      this.defaultEffort = effort
      this.persistSettings()
    }
    for (const id of SUPPORTED_PROVIDER_IDS) {
      this.syncAdapter(id)
    }
    return this.getProvider(this._activeProvider)
  }

  /** 将当前运行态恢复到用户的全局默认设置（新建会话或老会话无记录时使用）。 */
  restoreDefault(): ProviderStatus {
    this._effort = this.defaultEffort
    for (const id of SUPPORTED_PROVIDER_IDS) {
      this.runtimeModels[id] = this.defaultModels[id] ?? ""
      this.syncAdapter(id)
    }
    this._activeProvider = this.resolveDefaultProvider()
    if (this.cliOverrideModel) {
      this.runtimeModels[this._activeProvider] = this.cliOverrideModel
    }
    this.syncAdapter(this._activeProvider)
    return this.getProvider(this._activeProvider)
  }

  /**
   * 切入某个历史会话时按会话级记录还原 provider + model + effort（不覆写全局 settings.json）；
   * 若记录不存在、提供商不受支持或对应 Key 已清空，则平滑回退到用户全局最新默认。
   */
  applySessionModel(
    config?: Readonly<{ provider: string; model?: string; effort?: string }>,
  ): ApplySessionModelResult {
    if (!config || !isSupportedProvider(config.provider)) {
      return { restored: false, status: this.restoreDefault() }
    }
    const target = config.provider
    const key = this.auth[target]?.apiKey?.trim() ?? ""
    if (!key) {
      return { restored: false, status: this.restoreDefault() }
    }

    for (const id of SUPPORTED_PROVIDER_IDS) {
      this.runtimeModels[id] = this.defaultModels[id] ?? ""
    }
    const sessionModel = config.model?.trim()
    if (sessionModel) {
      this.runtimeModels[target] = sessionModel
    }
    this._effort = config.effort && isReasoningEffort(config.effort)
      ? config.effort
      : this.defaultEffort
    this._activeProvider = target
    for (const id of SUPPORTED_PROVIDER_IDS) {
      this.syncAdapter(id)
    }
    return { restored: true, status: this.getProvider(target) }
  }

  /** 向当前提供商的 /models 接口在线拉取可用模型列表。 */
  async fetchModels(
    id: SupportedProviderId = this._activeProvider,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const settings = this.resolveSettings(id)
    if (!settings.apiKey) {
      throw missingKeyError(id)
    }
    return listOpenAICompatibleModels(
      { baseUrl: settings.baseUrl, apiKey: settings.apiKey, timeoutMs: 15_000 },
      signal,
    )
  }

  /**
   * 复用当前 provider + model、强制关闭思考（effort: "off"）发起一次性轻量请求，
   * 专供 Auto 模式 L1 安全分类器使用（不带工具、短超时、低延迟）。
   */
  async reviewWithFastModel(
    messages: Message[],
    system: string,
    signal?: AbortSignal,
    timeoutMs = 12_000,
  ): Promise<string> {
    const id = this._activeProvider
    const spec = PROVIDER_SPECS[id]
    const settings = this.resolveSettings(id)
    if (!settings.apiKey) throw missingKeyError(id)
    if (!settings.model) throw missingModelError(id)

    const request = {
      ...createOpenAICompatibleRequest(settings.model, messages, [], system),
      ...spec.extraBody("off"),
    }
    const reply = await callOpenAICompatibleModel(
      { baseUrl: settings.baseUrl, apiKey: settings.apiKey, timeoutMs },
      request,
      signal,
    )
    return reply.text
  }

  private resolveDefaultProvider(): SupportedProviderId {
    if (this.cliOverrideProvider) return this.cliOverrideProvider
    if (this.defaultProvider) return this.defaultProvider
    for (const id of SUPPORTED_PROVIDER_IDS) {
      if ((this.auth[id]?.apiKey?.trim() ?? "").length > 0) return id
    }
    return "qwen"
  }

  private resolveSettings(id: SupportedProviderId) {
    const spec = PROVIDER_SPECS[id]
    const apiKey = this.auth[id]?.apiKey?.trim() ?? ""
    const model = this.runtimeModels[id]?.trim() || this.defaultModels[id]?.trim() || ""
    return {
      apiKey,
      model,
      baseUrl: spec.defaultBaseUrl,
      contextWindow: spec.resolveContextWindow
        ? spec.resolveContextWindow(model)
        : spec.defaultContextWindow,
    }
  }

  private syncAdapter(id: SupportedProviderId): () => void {
    const spec = PROVIDER_SPECS[id]
    const settings = this.resolveSettings(id)
    const adapter: LlmAdapter = !settings.apiKey
      ? {
          model: settings.model || "(not selected)",
          contextWindow: settings.contextWindow,
          async call() {
            throw missingKeyError(spec.id)
          },
          async *stream() {
            throw missingKeyError(spec.id)
          },
        }
      : !settings.model
        ? {
            model: "(not selected)",
            contextWindow: settings.contextWindow,
            async call() {
              throw missingModelError(spec.id)
            },
            async *stream() {
              throw missingModelError(spec.id)
            },
          }
        : createOpenAICompatibleAdapter(
            {
              provider: spec.id,
              baseUrlEnv: spec.baseUrlEnv,
              apiKeyEnv: spec.apiKeyEnv,
              modelEnv: spec.modelEnv,
              contextWindowEnv: spec.contextWindowEnv,
              effort: this._effort,
              extraBody: spec.extraBody,
            },
            {
              [spec.baseUrlEnv]: settings.baseUrl,
              [spec.apiKeyEnv]: settings.apiKey,
              [spec.modelEnv]: settings.model,
              [spec.contextWindowEnv]: String(settings.contextWindow),
            },
          )
    return this.ctx.llm.setAdapter(id, adapter)
  }

  private loadAll(): void {
    const hasNewFiles = existsSync(this.authFile) || existsSync(this.settingsFile)
    if (!hasNewFiles && existsSync(this.legacyFile)) {
      this.migrateLegacyFile()
      return
    }

    const authRaw = readJsonSafeSync(this.authFile) as Partial<AuthFile> | undefined
    if (authRaw && typeof authRaw === "object" && authRaw.version === 1 && authRaw.providers) {
      for (const id of SUPPORTED_PROVIDER_IDS) {
        const key = authRaw.providers[id]?.apiKey
        if (typeof key === "string") {
          this.auth[id] = { apiKey: key.trim() }
        }
      }
    }

    const settingsRaw = readJsonSafeSync(this.settingsFile) as Partial<SettingsFile> | undefined
    if (settingsRaw && typeof settingsRaw === "object" && settingsRaw.version === 1) {
      if (typeof settingsRaw.defaultProvider === "string" && isSupportedProvider(settingsRaw.defaultProvider)) {
        this.defaultProvider = settingsRaw.defaultProvider
      }
      if (typeof settingsRaw.defaultEffort === "string" && isReasoningEffort(settingsRaw.defaultEffort)) {
        this.defaultEffort = settingsRaw.defaultEffort
      }
      if (settingsRaw.models && typeof settingsRaw.models === "object") {
        for (const id of SUPPORTED_PROVIDER_IDS) {
          const model = settingsRaw.models[id]
          if (typeof model === "string" && model.trim()) {
            this.defaultModels[id] = model.trim()
            this.runtimeModels[id] = model.trim()
          }
        }
      }
    }
  }

  /** 将旧版 providers.json 自动无损拆分迁移为 auth.json + settings.json。 */
  private migrateLegacyFile(): void {
    const raw = readJsonSafeSync(this.legacyFile) as Partial<LegacyProvidersFile> | undefined
    if (!raw || typeof raw !== "object" || raw.version !== 1) return
    if (typeof raw.activeProvider === "string" && isSupportedProvider(raw.activeProvider)) {
      this.defaultProvider = raw.activeProvider
    }
    if (raw.providers && typeof raw.providers === "object") {
      for (const id of SUPPORTED_PROVIDER_IDS) {
        const entry = raw.providers[id]
        if (!entry || typeof entry !== "object") continue
        if (typeof entry.apiKey === "string") {
          this.auth[id] = { apiKey: entry.apiKey.trim() }
        }
        if (typeof entry.model === "string" && entry.model.trim()) {
          this.defaultModels[id] = entry.model.trim()
          this.runtimeModels[id] = entry.model.trim()
        }
      }
    }
    this.persistAuth()
    this.persistSettings()
  }

  private persistAuth(): void {
    const payload: AuthFile = {
      version: 1,
      providers: this.auth,
    }
    writeJsonAtomicSync(this.authFile, payload)
    // 保护包含 API Key 的凭据文件，仅当前用户可读写。
    if (process.platform !== "win32") {
      try {
        chmodSync(this.authFile, 0o600)
      } catch {
        // ignore chmod failures on restricted filesystems
      }
    }
  }

  private persistSettings(): void {
    const raw = readJsonSafeSync(this.settingsFile)
    const existing = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
    const payload: Record<string, unknown> = {
      ...existing,
      version: 1,
      ...(this.defaultProvider ? { defaultProvider: this.defaultProvider } : {}),
      defaultEffort: this.defaultEffort,
      models: this.defaultModels,
    }
    writeJsonAtomicSync(this.settingsFile, payload)
  }
}

function missingKeyError(provider: SupportedProviderId) {
  return createLlmRequestError({
    message: `API key not configured for "${provider}". Run /provider to set your API key first.`,
    code: "AUTHENTICATION",
  })
}

function missingModelError(provider: SupportedProviderId) {
  return createLlmRequestError({
    message: `No model selected for "${provider}". Run /model to fetch and select a model.`,
    code: "PROVIDER",
  })
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim()
  if (!trimmed) return "not set"
  if (trimmed.length <= 8) return "****"
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`
}
