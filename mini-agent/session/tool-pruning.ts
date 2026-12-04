import type { Message, ToolCall } from "../types.js"
import type { CompactionPolicy } from "./compaction.js"
import type { RequestEnvelope, TokenMeter } from "./token-meter.js"

const MIN_PRUNE_CHARS = 1000
const MIN_PROTECTED_TAIL_MESSAGES = 2

type ToolCallBrief = Readonly<{
  name: string
  argSummary?: string
}>

/**
 * 在发送给模型的 Layer 2 视图上按已裁剪集合替换旧的大段工具输出（Observation Masking），
 * 不改动 Layer 1 事件日志与 Layer 3 人类展示历史，且保持未新增裁剪时的前缀缓存完全稳定。
 */
export function applyToolOutputPruning(
  messages: readonly Message[],
  prunedIds: ReadonlySet<string>,
): Message[] {
  if (prunedIds.size === 0) return [...messages]

  const callIndex = indexToolCalls(messages)
  return messages.map((message) => {
    if (message.role !== "tool" || !prunedIds.has(message.toolCallId)) {
      return message
    }
    const { images: _droppedImages, ...rest } = message
    return {
      ...rest,
      text: formatPrunedPlaceholder(callIndex.get(message.toolCallId), message.text),
    }
  })
}

/**
 * 当上下文压力达到阈值时，优先挑选受保护尾部之前的旧非错误大段工具输出进行裁剪。
 * 返回本次新选出的 toolCallId 列表（不包含已裁剪项）。
 */
export function selectToolOutputsToPrune(
  messages: readonly Message[],
  alreadyPruned: ReadonlySet<string>,
  policy: CompactionPolicy,
  meter: TokenMeter,
  envelope?: RequestEnvelope,
): string[] {
  if (messages.length <= MIN_PROTECTED_TAIL_MESSAGES) return []

  const currentMessages = applyToolOutputPruning(messages, alreadyPruned)
  const threshold = Math.floor(policy.contextWindow * policy.thresholdRatio)
  if (meter.measure(currentMessages, envelope) < threshold) return []

  const includeActiveReasoning = currentMessages.at(-1)?.role === "tool"
  let lastUserIndex = -1
  for (let i = currentMessages.length - 1; i >= 0; i -= 1) {
    if (currentMessages[i]?.role === "user") {
      lastUserIndex = i
      break
    }
  }

  const retainTokens = Math.floor(policy.contextWindow * policy.retainRatio)
  let retainedTokens = 0
  let protectedStart = currentMessages.length
  while (protectedStart > 0) {
    const idx = protectedStart - 1
    const message = currentMessages[idx]
    if (!message) break
    const cost = meter.estimate(message, {
      includeReasoning: includeActiveReasoning && idx > lastUserIndex,
    })
    if (retainedTokens + cost > retainTokens) break
    retainedTokens += cost
    protectedStart = idx
  }

  const cutoff = Math.min(protectedStart, currentMessages.length - MIN_PROTECTED_TAIL_MESSAGES)
  if (cutoff <= 0) return []

  const selected: string[] = []
  for (let i = 0; i < cutoff; i += 1) {
    const message = messages[i]
    if (
      message?.role === "tool" &&
      !message.isError &&
      !alreadyPruned.has(message.toolCallId) &&
      (message.text.length >= MIN_PRUNE_CHARS || Boolean(message.images?.length))
    ) {
      selected.push(message.toolCallId)
    }
  }
  return selected
}

function indexToolCalls(messages: readonly Message[]): Map<string, ToolCallBrief> {
  const map = new Map<string, ToolCallBrief>()
  for (const message of messages) {
    if (message.role !== "assistant" || !message.toolCalls?.length) continue
    for (const call of message.toolCalls) {
      map.set(call.id, summarizeToolCall(call))
    }
  }
  return map
}

function summarizeToolCall(call: ToolCall): ToolCallBrief {
  try {
    const parsed = JSON.parse(call.arguments) as Record<string, unknown>
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const candidate =
        typeof parsed.path === "string" ? parsed.path
        : typeof parsed.pattern === "string" ? parsed.pattern
        : typeof parsed.command === "string" ? parsed.command
        : typeof parsed.name === "string" ? parsed.name
        : typeof parsed.job_id === "string" ? parsed.job_id
        : undefined
      if (candidate?.trim()) {
        const compact = candidate.trim().replace(/\s+/g, " ")
        return {
          name: call.name,
          argSummary: compact.length > 60 ? `${compact.slice(0, 57)}...` : compact,
        }
      }
    }
  } catch {
    // ignore malformed arguments
  }
  return { name: call.name }
}

function formatPrunedPlaceholder(brief: ToolCallBrief | undefined, originalText: string): string {
  const lineCount = originalText.length === 0 ? 0 : originalText.split(/\r?\n/).length
  const label = brief
    ? brief.argSummary
      ? `${brief.name}(${brief.argSummary})`
      : brief.name
    : "tool"
  const rereadHint = brief?.name === "read"
    ? " Avoid re-reading unless the file changed."
    : ""
  return `[Pruned output of ${label}: ${lineCount} lines / ${originalText.length} chars already inspected earlier.${rereadHint}]`
}
