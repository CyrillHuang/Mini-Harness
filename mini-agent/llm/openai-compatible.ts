import { errorMessage, readPositiveIntEnv } from "../core/utils.js"
import type { AssistantReply, LlmDelta, LlmUsage, Message, ToolSchema } from "../types.js"
import {
  createLlmRequestError,
  isContextWindowExceededError,
  normalizeLlmError,
  type LlmErrorCode,
  type LlmRequestError,
} from "./errors.js"
import type { LlmAdapter, LlmToolChoice, ReasoningEffort } from "./service.js"
import { parseSse } from "./sse.js"

/** 保留供应商的协议字段，工具参数仍可能是不完整的片段。 */
export type OpenAIChunk = {
  choices: Array<{
    index: number
    delta: {
      role?: string
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        index: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
      [key: string]: unknown
    }
    finish_reason?: string | null
  }>
  usage?: Record<string, unknown> | null
  [key: string]: unknown
}

export type OpenAIConnection = {
  baseUrl: string
  apiKey: string
  timeoutMs?: number
}

export function parseOpenAIChunk(data: string): OpenAIChunk {
  let chunk: unknown
  try {
    chunk = JSON.parse(data)
  } catch (cause) {
    throw createLlmRequestError({
      message: "Invalid JSON in OpenAI stream chunk",
      code: "PROVIDER",
    }, { cause })
  }

  if (typeof chunk !== "object" || chunk === null || Array.isArray(chunk)) {
    throw createLlmRequestError({
      message: "OpenAI stream chunk must be an object",
      code: "PROVIDER",
    })
  }
  if ("error" in chunk && chunk.error != null) {
    throw providerError(chunk.error, "OpenAI stream error")
  }
  const hasChoices = "choices" in chunk && Array.isArray(chunk.choices)
  const hasUsage = "usage" in chunk && chunk.usage != null && typeof chunk.usage === "object"
  if (!hasChoices) {
    if (hasUsage) {
      // 兼容部分供应商在流末尾发送不含 choices 的纯 usage 帧。
      return { ...(chunk as Record<string, unknown>), choices: [] } as OpenAIChunk
    }
    throw createLlmRequestError({
      message: "OpenAI stream chunk must contain a choices array",
      code: "PROVIDER",
    })
  }

  return chunk as OpenAIChunk
}

type OpenAICompatibleResponse = {
  error?: unknown
  choices?: Array<{
    message?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        id: string
        function: { name: string; arguments: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: Record<string, unknown> | null
}

export function createOpenAICompatibleRequest(
  model: string,
  messages: Message[],
  tools: ToolSchema[],
  system = "",
  toolChoice?: LlmToolChoice,
) {
  // 找到当前轮次的最后一条 user 消息：
  // - 该 user 之后的 assistant 消息（本轮工具调用循环）必须带回 reasoning_content（DeepSeek 思考模式要求）
  // - 之前已完成轮次的 assistant 消息发给 API 时剥离 reasoning_content 以节省上下文 token
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i
      break
    }
  }

  return {
    model,
    messages: [
      ...(system.length > 0 ? [{ role: "system" as const, content: system }] : []),
      ...messages.map((message, index) =>
        toOpenAICompatibleMessage(message, index > lastUserIndex),
      ),
    ],
    ...(tools.length > 0
      ? {
          tools,
          tool_choice: toolChoice ?? ("auto" as const),
        }
      : {}),
    stream: false,
  }
}

export async function listOpenAICompatibleModels(
  connection: OpenAIConnection,
  signal?: AbortSignal,
): Promise<string[]> {
  const effectiveSignal = combineSignalWithTimeout(signal, connection.timeoutMs ?? 15_000)
  let response: Response
  try {
    response = await fetch(
      `${connection.baseUrl.replace(/\/+$/, "")}/models`,
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${connection.apiKey}`,
        },
        signal: effectiveSignal,
      },
    )
  } catch (error) {
    if (signal?.aborted) throw error
    throw createLlmRequestError({
      message: errorMessage(error),
      code: "NETWORK",
    }, { cause: error })
  }

  if (!response.ok) {
    throw await responseError(response)
  }

  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw createLlmRequestError({
      message: `Invalid JSON response from /models: ${errorMessage(error)}`,
      code: "PROVIDER",
    }, { cause: error })
  }

  const data = body && typeof body === "object" && "data" in body && Array.isArray((body as { data?: unknown }).data)
    ? (body as { data: unknown[] }).data
    : undefined
  if (!data) {
    throw createLlmRequestError({
      message: "Provider /models response missing data array",
      code: "PROVIDER",
    })
  }

  const ids = new Set<string>()
  for (const item of data) {
    if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
      const id = (item as { id: string }).id.trim()
      if (id) ids.add(id)
    }
  }
  return [...ids].sort((left, right) => left.localeCompare(right))
}

export async function callOpenAICompatibleModel(
  connection: OpenAIConnection,
  request: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AssistantReply> {
  const response = await postChatCompletions(connection, request, signal)

  let rawText: string
  try {
    rawText = await response.text()
  } catch (error) {
    if (signal?.aborted) throw error
    throw createLlmRequestError({
      message: errorMessage(error),
      code: "NETWORK",
    }, { cause: error })
  }

  let body: OpenAICompatibleResponse
  try {
    body = JSON.parse(rawText) as OpenAICompatibleResponse
  } catch (error) {
    throw createLlmRequestError({
      message: `Invalid JSON response from LLM: ${errorMessage(error)}`,
      code: "PROVIDER",
    }, { cause: error })
  }

  if (body && typeof body === "object" && "error" in body && body.error != null) {
    throw providerError(body.error)
  }

  const message = body.choices?.[0]?.message
  if (!message) {
    throw createLlmRequestError({
      message: "LLM returned no assistant message",
      code: "PROVIDER",
    })
  }

  const usage = body.usage ? toOpenAICompatibleUsage(body.usage) : undefined
  return {
    role: "assistant",
    text: message.content ?? "",
    ...(message.reasoning_content ? { reasoning: message.reasoning_content } : {}),
    ...(message.tool_calls?.length
      ? {
          toolCalls: message.tool_calls.map((call) => ({
            id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          })),
        }
      : {}),
    ...(usage ? { usage } : {}),
    ...(body.choices?.[0]?.finish_reason
      ? { finishReason: body.choices[0].finish_reason }
      : {}),
  }
}

export async function* streamOpenAICompatibleModel(
  connection: OpenAIConnection,
  request: Record<string, unknown>,
  signal?: AbortSignal,
): AsyncGenerator<OpenAIChunk> {
  const streamRequest = {
    ...request,
    stream: true,
    stream_options: { include_usage: true },
  }

  // 流式请求改用「空闲超时」而非总时长硬超时：
  // 只要服务器持续吐出思考/正文/心跳字节，每次收到数据块都会重置计时器，避免长思考被误掐断。
  const idleTimeoutMs = connection.timeoutMs
  const streamController = new AbortController()
  let timedOut = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }
  const resetIdleTimer = () => {
    clearIdleTimer()
    if (!idleTimeoutMs || idleTimeoutMs <= 0) return
    idleTimer = setTimeout(() => {
      timedOut = true
      const seconds = Math.max(1, Math.round(idleTimeoutMs / 1000))
      streamController.abort(
        new Error(`LLM stream timed out after ${seconds}s without data`),
      )
    }, idleTimeoutMs)
  }

  const onExternalAbort = () => {
    clearIdleTimer()
    streamController.abort(signal?.reason)
  }
  if (signal) {
    if (signal.aborted) {
      streamController.abort(signal.reason)
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true })
    }
  }

  try {
    resetIdleTimer()
    const response = await postChatCompletions(
      { ...connection, timeoutMs: undefined },
      streamRequest,
      streamController.signal,
    )
    resetIdleTimer()

    for await (const data of parseSse(response.body, resetIdleTimer)) {
      yield parseOpenAIChunk(data)
    }
  } catch (error) {
    if (signal?.aborted) throw error
    if (timedOut) {
      throw createLlmRequestError(
        {
          message: errorMessage(streamController.signal.reason ?? error),
          code: "NETWORK",
        },
        { cause: error },
      )
    }
    throw normalizeLlmError(error)
  } finally {
    clearIdleTimer()
    signal?.removeEventListener("abort", onExternalAbort)
  }
}

export function toOpenAICompatibleUsage(
  usage: Record<string, unknown>,
): LlmUsage | undefined {
  const promptDetails =
    usage.prompt_tokens_details &&
    typeof usage.prompt_tokens_details === "object" &&
    !Array.isArray(usage.prompt_tokens_details)
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : undefined
  const cachedTokens =
    typeof usage.prompt_cache_hit_tokens === "number"
      ? usage.prompt_cache_hit_tokens
      : typeof promptDetails?.cached_tokens === "number"
        ? promptDetails.cached_tokens
        : undefined

  const normalized: LlmUsage = {
    ...(typeof usage.prompt_tokens === "number"
      ? { inputTokens: usage.prompt_tokens }
      : {}),
    ...(typeof usage.completion_tokens === "number"
      ? { outputTokens: usage.completion_tokens }
      : {}),
    ...(typeof usage.total_tokens === "number"
      ? { totalTokens: usage.total_tokens }
      : {}),
    ...(cachedTokens !== undefined ? { cachedInputTokens: cachedTokens } : {}),
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

export function toOpenAICompatibleDelta(chunk: OpenAIChunk): LlmDelta | undefined {
  const choice = chunk.choices[0]
  const content = choice?.delta.content
  const reasoning = choice?.delta.reasoning_content
  const usage = chunk.usage ? toOpenAICompatibleUsage(chunk.usage) : undefined
  const delta: LlmDelta = {
    ...(typeof content === "string" && content.length > 0 ? { text: content } : {}),
    ...(typeof reasoning === "string" && reasoning.length > 0
      ? { reasoning }
      : {}),
    ...(choice?.finish_reason != null
      ? { finishReason: choice.finish_reason }
      : {}),
    ...(choice?.delta.tool_calls?.length
      ? {
          toolCalls: choice.delta.tool_calls.map((call) => ({
            index: call.index,
            ...(call.id ? { id: call.id } : {}),
            ...(call.function?.name ? { name: call.function.name } : {}),
            ...(call.function?.arguments
              ? { arguments: call.function.arguments }
              : {}),
          })),
        }
      : {}),
    ...(usage ? { usage } : {}),
  }
  return Object.keys(delta).length > 0 ? delta : undefined
}

export type { ReasoningEffort }

export type OpenAIProviderConfig = {
  provider: string
  baseUrlEnv: string
  apiKeyEnv: string
  modelEnv: string
  contextWindowEnv: string
  effort?: ReasoningEffort
  extraBody?: (effort: ReasoningEffort) => Record<string, unknown>
  maxRetries?: number
  baseRetryDelayMs?: number
  timeoutMs?: number
}

/** 创建配置驱动的 OpenAI-Compatible Adapter（带 429/5xx/网络重试与超时）。 */
export function createOpenAICompatibleAdapter(
  config: OpenAIProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): LlmAdapter {
  const baseUrl = env[config.baseUrlEnv]?.trim()
  const apiKey = env[config.apiKeyEnv]?.trim()
  const model = env[config.modelEnv]?.trim()

  if (!baseUrl || !apiKey || !model) {
    throw new Error(
      `Missing ${config.baseUrlEnv}, ${config.apiKeyEnv}, or ${config.modelEnv}`,
    )
  }

  const rawContextWindow = env[config.contextWindowEnv]
  const contextWindow = rawContextWindow
    ? readPositiveIntEnv(rawContextWindow, 0) || undefined
    : undefined
  const effort: ReasoningEffort = config.effort ?? "high"
  const defaultExtraBody = config.extraBody?.(effort) ?? {}
  const resolveExtraBody = (override?: ReasoningEffort) =>
    override !== undefined ? (config.extraBody?.(override) ?? {}) : defaultExtraBody
  const maxRetries = config.maxRetries ?? 2
  const baseDelayMs = config.baseRetryDelayMs ?? 400
  const connection: OpenAIConnection = {
    baseUrl,
    apiKey,
    timeoutMs: config.timeoutMs ?? 120_000,
  }

  return {
    model,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    call(messages, tools, signal, system, callOptions) {
      const request = {
        ...createOpenAICompatibleRequest(model, messages, tools, system, callOptions?.toolChoice),
        ...resolveExtraBody(callOptions?.effort),
      }
      return withRetry(
        () => callOpenAICompatibleModel(connection, request, signal),
        maxRetries,
        baseDelayMs,
        signal,
      )
    },
    async *stream(messages, tools, signal, system, callOptions) {
      const request = {
        ...createOpenAICompatibleRequest(model, messages, tools, system, callOptions?.toolChoice),
        ...resolveExtraBody(callOptions?.effort),
      }
      let attempt = 0
      while (true) {
        let emittedAny = false
        try {
          for await (const chunk of streamOpenAICompatibleModel(
            connection,
            request,
            signal,
          )) {
            const delta = toOpenAICompatibleDelta(chunk)
            if (delta) {
              emittedAny = true
              yield delta
            }
          }
          return
        } catch (error) {
          if (
            emittedAny ||
            signal?.aborted ||
            attempt >= maxRetries ||
            !isRetryableLlmError(error)
          ) {
            throw error
          }
          await sleepWithSignal(retryDelay(baseDelayMs, attempt), signal)
          attempt += 1
        }
      }
    },
  }
}

async function postChatCompletions(
  connection: OpenAIConnection,
  request: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const effectiveSignal = combineSignalWithTimeout(signal, connection.timeoutMs)
  let response: Response
  try {
    response = await fetch(
      `${connection.baseUrl.replace(/\/+$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${connection.apiKey}`,
        },
        signal: effectiveSignal,
        body: JSON.stringify(request),
      },
    )
  } catch (error) {
    if (signal?.aborted) throw error
    throw createLlmRequestError({
      message: errorMessage(error),
      code: "NETWORK",
    }, { cause: error })
  }

  if (!response.ok) {
    throw await responseError(response)
  }
  return response
}

function combineSignalWithTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  if (!timeoutMs || timeoutMs <= 0) return signal
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
}

async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number,
  baseDelayMs: number,
  signal?: AbortSignal,
): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await operation()
    } catch (error) {
      if (
        signal?.aborted ||
        attempt >= maxRetries ||
        !isRetryableLlmError(error)
      ) {
        throw error
      }
      await sleepWithSignal(retryDelay(baseDelayMs, attempt), signal)
      attempt += 1
    }
  }
}

function isRetryableLlmError(error: unknown): boolean {
  const failure = (error as Partial<LlmRequestError>)?.failure
  if (!failure) return false
  if (failure.code === "NETWORK" || failure.code === "QUOTA") return true
  if (failure.status !== undefined && failure.status >= 500 && failure.status < 600) {
    return true
  }
  return false
}

function retryDelay(baseDelayMs: number, attempt: number): number {
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseDelayMs * 0.25)))
  return baseDelayMs * (2 ** attempt) + jitter
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

type ProviderErrorBody = {
  code?: unknown
  type?: unknown
  message?: unknown
  error?: unknown
}

function providerError(value: unknown, prefix?: string) {
  const body = asProviderErrorBody(value)
  const providerCode = stringValue(body?.code)
  const providerType = stringValue(body?.type)
  const providerMessage = stringValue(body?.message) ?? "Unknown provider error"
  const detail = [providerCode, providerType, providerMessage]
    .filter((item): item is string => item !== undefined)
    .join(" ")
  const code: LlmErrorCode = isContextWindowExceededError(detail)
    ? "CONTEXT_WINDOW_EXCEEDED"
    : "PROVIDER"
  return createLlmRequestError({
    message: prefix ? `${prefix}: ${providerMessage}` : providerMessage,
    code,
    ...(providerCode ? { providerCode } : {}),
    ...(providerType ? { providerType } : {}),
  })
}

async function responseError(response: Response) {
  let rawText = ""
  try {
    rawText = await response.text()
  } catch {
    rawText = ""
  }

  let body: unknown
  if (rawText.trim().length > 0) {
    try {
      body = JSON.parse(rawText)
    } catch {
      body = undefined
    }
  }

  const raw = asProviderErrorBody(body)
  const nested = raw?.error === undefined ? raw : asProviderErrorBody(raw.error)
  const providerCode = stringValue(nested?.code)
  const providerType = stringValue(nested?.type)
  const fallbackSnippet = rawText.trim().slice(0, 200)
  const providerMessage = stringValue(nested?.message)
    ?? (fallbackSnippet ? `HTTP ${response.status}: ${fallbackSnippet}` : `LLM request failed: HTTP ${response.status}`)
  const detail = [providerCode, providerType, providerMessage]
    .filter((item): item is string => item !== undefined)
    .join(" ")

  // 按 dsh 的边界处理 HTTP 错误：只有 400 且供应商明确说明上下文
  // 超限时才进入压缩；429 映射为 QUOTA；413/5xx 不会仅凭文案触发压缩。
  const code: LlmErrorCode =
    response.status === 401 || response.status === 403
      ? "AUTHENTICATION"
      : response.status === 429
        ? "QUOTA"
        : response.status === 400 && isContextWindowExceededError(detail)
          ? "CONTEXT_WINDOW_EXCEEDED"
          : "PROVIDER"
  return createLlmRequestError({
    message: providerMessage,
    code,
    status: response.status,
    ...(providerCode ? { providerCode } : {}),
    ...(providerType ? { providerType } : {}),
  })
}

function asProviderErrorBody(value: unknown): ProviderErrorBody | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as ProviderErrorBody
    : undefined
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function toOpenAICompatibleMessage(message: Message, includeReasoning = false) {
  if (message.role === "user") {
    return { role: "user", content: message.text }
  }

  if (message.role === "assistant") {
    return {
      role: "assistant",
      content: message.text,
      ...(includeReasoning && message.reasoning !== undefined
        ? { reasoning_content: message.reasoning }
        : {}),
      ...(message.toolCalls?.length
        ? {
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: "function" as const,
              function: { name: call.name, arguments: call.arguments },
            })),
          }
        : {}),
    }
  }

  if (!message.isError && message.images?.length) {
    return {
      role: "tool" as const,
      tool_call_id: message.toolCallId,
      content: [
        { type: "text" as const, text: message.text },
        ...message.images.map((image) => ({
          type: "image_url" as const,
          image_url: { url: `data:${image.mimeType};base64,${image.data}` },
        })),
      ],
    }
  }

  return {
    role: "tool",
    tool_call_id: message.toolCallId,
    content: message.isError ? `Error: ${message.text}` : message.text,
  }
}
