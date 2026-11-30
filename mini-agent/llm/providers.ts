import { chmodSync } from "node:fs"
import { join } from "node:path"
import { Service, type Context } from "@deepseek-ai/cordis"
import { readJsonSafeSync, writeJsonAtomicSync } from "../core/fs-atomic.js"
import { readPositiveIntEnv } from "../core/utils.js"
import { agentStateDir } from "../session/storage-path.js"
import { createLlmRequestError } from "./errors.js"
import {
  createOpenAICompatibleAdapter,
  listOpenAICompatibleModels,
} from "./openai-compatible.js"
import type { LlmAdapter } from "./service.js"

export type SupportedProviderId = "qwen" | "deepseek"

export type ProviderSpec = Readonly<{
  id: SupportedProviderId
  label: string
  defaultBaseUrl: string
  defaultContextWindow: number
  baseUrlEnv: string
  apiKeyEnv: string
  modelEnv: string
  contextWindowEnv: string
  thinkingEnv: string
  extraBody: (thinkingEnabled: boolean) => Record<string, unknown>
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
    thinkingEnv: "QWEN_THINKING",
    extraBody: (thinkingEnabled) => ({
      enable_thinking: thinkingEnabled,
    }),
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    defaultContextWindow: 65536,
    baseUrlEnv: "DEEPSEEK_BASE_URL",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    modelEnv: "DEEPSEEK_MODEL",
    contextWindowEnv: "DEEPSEEK_CONTEXT_WINDOW",
    thinkingEnv: "DEEPSEEK_THINKING",
    extraBody: (thinkingEnabled) => ({
      thinking: { type: thinkingEnabled ? "enabled" : "disabled" },
    }),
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
  baseUrl: string
  contextWindow: number
  hasApiKey: boolean
  maskedApiKey: string
}>

type SavedProviderEntry = {
  apiKey?: string
  model?: string
  baseUrl?: string
}

type SavedProvidersFile = {
  version: 1
  activeProvider?: SupportedProviderId
  providers?: Partial<Record<SupportedProviderId, SavedProviderEntry>>
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    providers: ProviderConfigService
  }
}

export type ProviderConfigOptions = {
  initialProvider?: SupportedProviderId
  env?: NodeJS.ProcessEnv
}

/** 管理受支持的 LLM 提供商配置（qwen / deepseek）、API Key 持久化、在线模型拉取与热切换。 */
export class ProviderConfigService extends Service {
  static inject = ["llm"]

  private readonly env: NodeJS.ProcessEnv
  private readonly file: string
  private _activeProvider: SupportedProviderId
  private readonly saved: Partial<Record<SupportedProviderId, SavedProviderEntry>> = {}

  constructor(ctx: Context, options: ProviderConfigOptions = {}) {
    super(ctx, "providers")
    this.env = options.env ?? process.env
    this.file = join(agentStateDir(this.env), "providers.json")

    const disk = this.loadSaved()
    if (disk.providers) {
      for (const id of SUPPORTED_PROVIDER_IDS) {
        const entry = disk.providers[id]
        if (entry) this.saved[id] = { ...entry }
      }
    }

    const envProvider = this.env.MINI_AGENT_PROVIDER?.trim()
    this._activeProvider =
      options.initialProvider ??
      (envProvider && isSupportedProvider(envProvider) ? envProvider : undefined) ??
      disk.activeProvider ??
      "qwen"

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
      baseUrl: resolved.baseUrl,
      contextWindow: resolved.contextWindow,
      hasApiKey: resolved.apiKey.length > 0,
      maskedApiKey: maskApiKey(resolved.apiKey),
    }
  }

  selectProvider(id: SupportedProviderId): ProviderStatus {
    this._activeProvider = id
    this.syncAdapter(id)
    this.persist()
    return this.getProvider(id)
  }

  setApiKey(id: SupportedProviderId, apiKey: string): ProviderStatus {
    const trimmed = apiKey.trim()
    this.saved[id] = { ...this.saved[id], apiKey: trimmed }
    this.syncAdapter(id)
    this.persist()
    return this.getProvider(id)
  }

  /** 清除指定提供商的 API Key（即使 .env 中有配置也会显式置空，方便测试无 Key 场景）。 */
  clearApiKey(id: SupportedProviderId): ProviderStatus {
    return this.setApiKey(id, "")
  }

  setModel(model: string, id: SupportedProviderId = this._activeProvider): ProviderStatus {
    const trimmed = model.trim()
    if (!trimmed) throw new Error("Model name must not be empty")
    const settings = this.resolveSettings(id)
    if (!settings.apiKey) {
      throw missingKeyError(id)
    }
    this.saved[id] = { ...this.saved[id], model: trimmed }
    this.syncAdapter(id)
    this.persist()
    return this.getProvider(id)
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

  private resolveSettings(id: SupportedProviderId) {
    const spec = PROVIDER_SPECS[id]
    const saved = this.saved[id]
    // saved.apiKey === "" 表示用户显式清空，不再回退到环境变量。
    const apiKey = saved?.apiKey !== undefined
      ? saved.apiKey.trim()
      : (this.env[spec.apiKeyEnv]?.trim() || "")
    const model = saved?.model?.trim() || this.env[spec.modelEnv]?.trim() || ""
    const baseUrl = saved?.baseUrl?.trim() || this.env[spec.baseUrlEnv]?.trim() || spec.defaultBaseUrl
    const contextWindow = readPositiveIntEnv(
      this.env[spec.contextWindowEnv],
      spec.defaultContextWindow,
    )
    return { apiKey, model, baseUrl, contextWindow }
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
              thinkingEnv: spec.thinkingEnv,
              extraBody: spec.extraBody,
            },
            {
              ...this.env,
              [spec.baseUrlEnv]: settings.baseUrl,
              [spec.apiKeyEnv]: settings.apiKey,
              [spec.modelEnv]: settings.model,
              [spec.contextWindowEnv]: String(settings.contextWindow),
            },
          )
    return this.ctx.llm.setAdapter(id, adapter)
  }

  private loadSaved(): SavedProvidersFile {
    const raw = readJsonSafeSync(this.file)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { version: 1 }
    }
    const data = raw as Partial<SavedProvidersFile>
    if (data.version !== 1) return { version: 1 }
    const activeProvider =
      typeof data.activeProvider === "string" && isSupportedProvider(data.activeProvider)
        ? data.activeProvider
        : undefined
    const providers: Partial<Record<SupportedProviderId, SavedProviderEntry>> = {}
    if (data.providers && typeof data.providers === "object") {
      for (const id of SUPPORTED_PROVIDER_IDS) {
        const entry = (data.providers as Record<string, unknown>)[id]
        if (!entry || typeof entry !== "object") continue
        const candidate = entry as Record<string, unknown>
        providers[id] = {
          ...(typeof candidate.apiKey === "string" ? { apiKey: candidate.apiKey } : {}),
          ...(typeof candidate.model === "string" ? { model: candidate.model } : {}),
          ...(typeof candidate.baseUrl === "string" ? { baseUrl: candidate.baseUrl } : {}),
        }
      }
    }
    return { version: 1, activeProvider, providers }
  }

  private persist(): void {
    const payload: SavedProvidersFile = {
      version: 1,
      activeProvider: this._activeProvider,
      providers: this.saved,
    }
    writeJsonAtomicSync(this.file, payload)
    // 保护包含 API Key 的配置文件，仅当前用户可读写。
    if (process.platform !== "win32") {
      try {
        chmodSync(this.file, 0o600)
      } catch {
        // ignore chmod failures on restricted filesystems
      }
    }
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
