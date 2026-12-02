import type { Message } from "../types.js"
import { activeLogEntries } from "./projection.js"
import type { LogEntry } from "./session.js"

const COMPACTED_SUMMARY_OPEN = "<compacted-summary>"
const COMPACTED_SUMMARY_CLOSE = "</compacted-summary>"

/** 面向会话区展示的单一历史条目：普通对话消息或按触发时刻落位的压缩摘要节点。 */
export type SessionHistoryItem =
  | Readonly<{
      kind: "message"
      seq?: number
      message: Message
    }>
  | Readonly<{
      kind: "compaction"
      id: string
      seq?: number
      summary: string
    }>

/** 若文本是压缩摘要消息，返回去掉包裹标签后的纯摘要正文；否则返回 undefined。 */
export function extractCompactedSummary(text: string): string | undefined {
  if (!text.startsWith(COMPACTED_SUMMARY_OPEN) || !text.endsWith(COMPACTED_SUMMARY_CLOSE)) {
    return undefined
  }
  return text
    .slice(COMPACTED_SUMMARY_OPEN.length, text.length - COMPACTED_SUMMARY_CLOSE.length)
    .trim()
}

/**
 * 从总日志派生独立的会话区历史视图（Layer 3），与发给模型的 surface（Layer 2）彻底隔离：
 * - 过滤被 /undo 撤销的 turn；
 * - 忽略 compaction 的 surfaceOp: replace 删除语义，完整保留所有历史对话与工具记录；
 * - 在每次成功压缩发生的日志位置插入独立的 compaction 摘要节点。
 */
export function deriveSessionHistory(entries: readonly LogEntry[]): SessionHistoryItem[] {
  const active = activeLogEntries(entries)
  const failedCompactionIds = new Set<string>()
  for (const entry of active) {
    if (entry.type === "compaction/end" && entry.data.error !== undefined) {
      failedCompactionIds.add(entry.data.compactionId)
    }
  }

  const items: SessionHistoryItem[] = []
  let consumedNextReplace = false

  for (const entry of active) {
    if (entry.type === "compaction/summary") {
      if (failedCompactionIds.has(entry.data.compactionId)) continue
      items.push({
        kind: "compaction",
        id: entry.data.compactionId,
        seq: entry.seq,
        summary: entry.data.summary.trim(),
      })
      consumedNextReplace = true
      continue
    }

    if (entry.type === "compaction/end") {
      consumedNextReplace = false
      continue
    }

    if (entry.type === "user/message") {
      if (entry.surfaceOp === "append") {
        items.push({ kind: "message", seq: entry.seq, message: entry.data })
        continue
      }
      if (consumedNextReplace) {
        consumedNextReplace = false
        continue
      }
      const fallbackSummary = extractCompactedSummary(entry.data.text)
      if (fallbackSummary !== undefined) {
        items.push({
          kind: "compaction",
          id: `compaction:${entry.seq}`,
          seq: entry.seq,
          summary: fallbackSummary,
        })
      }
      continue
    }

    if (entry.type === "assistant/message" && entry.surfaceOp === "append") {
      items.push({ kind: "message", seq: entry.seq, message: entry.data })
      continue
    }

    if (entry.type === "tool/result" && entry.surfaceOp === "append") {
      items.push({ kind: "message", seq: entry.seq, message: entry.data })
    }
  }

  return items
}

/** 将纯 Message 列表包装为会话历史条目（供无完整日志的单元测试或预览使用）。 */
export function historyFromMessages(messages: readonly Message[]): SessionHistoryItem[] {
  return messages.map((message, index) => {
    if (message.role === "user") {
      const summary = extractCompactedSummary(message.text)
      if (summary !== undefined) {
        return {
          kind: "compaction" as const,
          id: `compaction:${index}`,
          summary,
        }
      }
    }
    return { kind: "message" as const, message }
  })
}
