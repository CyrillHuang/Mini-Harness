import type { Message } from "../types.js"

export type RequestEnvelope = Readonly<{
  sessionId?: string
  provider: string
  model: string
  systemPrompt: string
  toolsSchema: string
}>

export type ProviderUsageSample = Readonly<{
  envelope: RequestEnvelope
  messages: readonly Message[]
  inputTokens: number
}>

export type TokenMeasurement = Readonly<{
  totalTokens: number
  baselineKind: "estimated" | "usage"
}>

export type TokenMeasureOptions = Readonly<{
  /** 是否计入当前未结束轮次中最后一条 user 之后的 reasoning_content。 */
  includeActiveReasoning?: boolean
}>

export type TokenEstimateOptions = Readonly<{
  /** 是否把 assistant.reasoning 计入单条消息体积。 */
  includeReasoning?: boolean
}>

export type TokenMeter = {
  estimate(message: Message, options?: TokenEstimateOptions): number
  measure(messages: readonly Message[], envelope?: RequestEnvelope): number
}

export type UsageAnchoredTokenMeter = TokenMeter & {
  hasAnchor(envelope?: RequestEnvelope): boolean
  measureDetails(
    messages: readonly Message[],
    envelope?: RequestEnvelope,
    options?: TokenMeasureOptions,
  ): TokenMeasurement
  recordUsage(sample: ProviderUsageSample): boolean
  reset(): void
}

const IMAGE_ESTIMATE_TOKENS = 1000

/** 创建不依赖具体模型 tokenizer 的保守估算器（对 ASCII 与 CJK 分别加权）。 */
export function createTokenMeter(
  charsPerToken = 4,
  blockOverhead = 4,
  roleOverhead = 4,
): TokenMeter {
  validateMeterOptions(charsPerToken, blockOverhead, roleOverhead)

  return {
    estimate(message, options) {
      const imageTokens =
        message.role === "tool" && message.images?.length
          ? message.images.length * IMAGE_ESTIMATE_TOKENS
          : 0
      const baseTokens =
        estimateTextTokens(messageContent(message), charsPerToken) +
        imageTokens +
        blockOverhead +
        roleOverhead
      if (options?.includeReasoning && message.role === "assistant" && message.reasoning) {
        return baseTokens + estimateTextTokens(message.reasoning, charsPerToken)
      }
      return baseTokens
    },
    measure(messages, envelope) {
      const messageTokens = messages.reduce(
        (total, message) => total + this.estimate(message),
        0,
      )
      return messageTokens + estimateEnvelope(envelope, charsPerToken)
    },
  }
}

/** 用供应商真实 inputTokens 校准估算基线，并感知同轮保留、跨轮剥离的 reasoning_content。 */
export function createUsageAnchoredTokenMeter(
  charsPerToken = 4,
  blockOverhead = 4,
  roleOverhead = 4,
): UsageAnchoredTokenMeter {
  const base = createTokenMeter(charsPerToken, blockOverhead, roleOverhead)
  let anchor: {
    envelope: RequestEnvelope
    permEstimatedTokens: number
    fullEstimatedTokens: number
    providerTokens: number
  } | undefined

  const estimateWireRequest = (
    messages: readonly Message[],
    envelope: RequestEnvelope | undefined,
    includeActiveReasoning: boolean,
  ): number => {
    const permanent = base.measure(messages, envelope)
    if (!includeActiveReasoning) return permanent
    const lastUserIdx = lastUserMessageIndex(messages)
    let reasoningTokens = 0
    for (let i = lastUserIdx + 1; i < messages.length; i += 1) {
      const msg = messages[i]
      if (msg?.role === "assistant" && msg.reasoning) {
        reasoningTokens += estimateTextTokens(msg.reasoning, charsPerToken)
      }
    }
    return permanent + reasoningTokens
  }

  return {
    estimate: base.estimate,
    hasAnchor(envelope) {
      return Boolean(anchor && envelope && sameEnvelope(anchor.envelope, envelope))
    },
    measure(messages, envelope) {
      return this.measureDetails(messages, envelope).totalTokens
    },
    measureDetails(messages, envelope, options) {
      // 同轮工具循环未结束时（末尾为 tool 结果），下一步请求仍需带回本轮 reasoning_content；
      // 一旦本轮结束或进入新一轮 user 提问，历史 reasoning_content 均不再发送。
      const includeReasoning =
        options?.includeActiveReasoning ?? (messages.at(-1)?.role === "tool")
      const estimatedTokens = estimateWireRequest(
        messages,
        envelope,
        includeReasoning,
      )
      if (!anchor || !envelope || !sameEnvelope(anchor.envelope, envelope)) {
        return { totalTokens: estimatedTokens, baselineKind: "estimated" }
      }

      if (includeReasoning) {
        return {
          totalTokens: Math.max(
            0,
            anchor.providerTokens + estimatedTokens - anchor.fullEstimatedTokens,
          ),
          baselineKind: "usage",
        }
      }

      const permanentProviderBaseline =
        anchor.fullEstimatedTokens > 0 &&
        anchor.fullEstimatedTokens !== anchor.permEstimatedTokens
          ? Math.round(
              anchor.providerTokens *
                (anchor.permEstimatedTokens / anchor.fullEstimatedTokens),
            )
          : anchor.providerTokens

      return {
        totalTokens: Math.max(
          0,
          permanentProviderBaseline + estimatedTokens - anchor.permEstimatedTokens,
        ),
        baselineKind: "usage",
      }
    },
    recordUsage(sample) {
      if (!Number.isSafeInteger(sample.inputTokens) || sample.inputTokens < 0) {
        return false
      }

      const permEstimatedTokens = estimateWireRequest(
        sample.messages,
        sample.envelope,
        false,
      )
      const fullEstimatedTokens = estimateWireRequest(
        sample.messages,
        sample.envelope,
        true,
      )
      anchor = {
        envelope: { ...sample.envelope },
        permEstimatedTokens,
        fullEstimatedTokens,
        providerTokens: sample.inputTokens,
      }
      return true
    },
    reset() {
      anchor = undefined
    },
  }
}

function lastUserMessageIndex(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return i
  }
  return -1
}

function messageContent(message: Message): string {
  if (message.role === "assistant") {
    const calls = (message.toolCalls ?? [])
      .map((call) => `${call.id}\n${call.name}\n${call.arguments}`)
      .join("\n")
    return calls.length > 0 ? `${message.text}\n${calls}` : message.text
  }

  if (message.role === "tool") {
    return `${message.toolCallId}\n${message.isError ? "error" : "success"}\n${message.text}`
  }

  return message.text
}

function estimateEnvelope(
  envelope: RequestEnvelope | undefined,
  charsPerToken: number,
): number {
  if (!envelope) return 0
  return estimateTextTokens(
    `${envelope.systemPrompt}\n${envelope.toolsSchema}`,
    charsPerToken,
  )
}

function sameEnvelope(left: RequestEnvelope, right: RequestEnvelope): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.systemPrompt === right.systemPrompt &&
    left.toolsSchema === right.toolsSchema
  )
}

/** 零数组分配的 ASCII / 非 ASCII (CJK) 混合 token 估算。 */
function estimateTextTokens(text: string, charsPerToken: number): number {
  let ascii = 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
      nonAscii += 1
    } else if (code <= 0x7f) {
      ascii += 1
    } else {
      nonAscii += 1
    }
  }
  // CJK 及其他多字节字符通常约 1~1.5 字符 / token；ASCII 按 charsPerToken 折算。
  return Math.ceil(ascii / charsPerToken + nonAscii * 0.75)
}

function validateMeterOptions(
  charsPerToken: number,
  blockOverhead: number,
  roleOverhead: number,
): void {
  if (!Number.isFinite(charsPerToken) || charsPerToken <= 0) {
    throw new Error("charsPerToken must be greater than zero")
  }
  if (!Number.isFinite(blockOverhead) || blockOverhead < 0) {
    throw new Error("blockOverhead must not be negative")
  }
  if (!Number.isFinite(roleOverhead) || roleOverhead < 0) {
    throw new Error("roleOverhead must not be negative")
  }
}
