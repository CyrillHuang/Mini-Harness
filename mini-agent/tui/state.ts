import type { ContextUsageSnapshot } from "../agent/service.js"
import {
  historyFromMessages,
  type SessionHistoryItem,
} from "../session/history.js"
import type { LogEntry, TurnEndReason } from "../session/session.js"
import type { SubagentTraceSnapshot } from "../subagents/types.js"
import type { ApprovalOutcome, ApprovalRequest } from "../tools/permission.js"
import type { LlmDelta, Message } from "../types.js"
import { matchSlashCommands, type SlashCommandSpec } from "./commands.js"
import { moveCursorLeft, moveCursorRight } from "./terminal.js"

export { extractCompactedSummary } from "../session/history.js"

export function thinkingToggleId(itemIndex: number): string {
  return `thinking:${itemIndex}`
}

export function compactionToggleId(itemIndex: number): string {
  return `compaction:${itemIndex}`
}

/** 保存当前一次交互的显示数据，不持有终端或 Agent。 */
export class TuiState {
  history: readonly SessionHistoryItem[] = []
  pendingUserText = ""
  pendingText = ""
  pendingReasoning = ""
  running = false
  input = ""
  cursor = 0
  slashMenuIndex = 0
  scrollOffset = 0
  reason?: TurnEndReason
  notice?: string
  compactingNotice?: string
  queuedSteers: readonly string[] = []
  contextUsage?: ContextUsageSnapshot
  approval?: ApprovalRequest
  approvalQueueSize = 0
  approvalInput = ""
  focusedToolId?: string
  revealFocus = false
  readonly approvalDecisions = new Map<string, ApprovalOutcome>()
  readonly expandedTools = new Set<string>()
  readonly startedToolIds = new Set<string>()
  readonly subagentTraces = new Map<string, SubagentTraceSnapshot>()
  readonly subagentLoading = new Set<string>()
  subagentTraceVersion = 0
  private lastAssistantSeq = -1
  private userCount = 0
  // 记录提交前已有的 user 消息数量，避免重复文本被旧消息提前匹配掉。
  private pendingUserBaseline?: number
  // 有日志时优先用 seq 判断“这一次”是否已经入账，兼容压缩后消息数量减少。
  private pendingUserBaselineSeq?: number

  /** 切换 Session 时清空上一会话的显示状态。 */
  resetSession(): void {
    this.history = []
    this.pendingUserText = ""
    this.pendingText = ""
    this.pendingReasoning = ""
    this.running = false
    this.input = ""
    this.cursor = 0
    this.slashMenuIndex = 0
    this.scrollOffset = 0
    this.reason = undefined
    this.notice = undefined
    this.compactingNotice = undefined
    this.queuedSteers = []
    this.contextUsage = undefined
    this.approval = undefined
    this.approvalQueueSize = 0
    this.approvalInput = ""
    this.focusedToolId = undefined
    this.revealFocus = false
    this.approvalDecisions.clear()
    this.expandedTools.clear()
    this.startedToolIds.clear()
    this.subagentTraces.clear()
    this.subagentLoading.clear()
    this.subagentTraceVersion += 1
    this.lastAssistantSeq = -1
    this.userCount = 0
    this.pendingUserBaseline = undefined
    this.pendingUserBaselineSeq = undefined
  }

  begin(userText: string, entries: readonly LogEntry[] = []): void {
    this.pendingUserText = userText
    this.pendingUserBaseline = this.userCount
    this.pendingUserBaselineSeq = entries
      .filter((entry) => entry.type === "user/message" && entry.surfaceOp === "append")
      .at(-1)?.seq
    this.beginTurn()
  }

  /** 进入一个 Agent turn；也用于后台通知唤醒的自主 turn。 */
  beginTurn(): void {
    this.pendingText = ""
    this.pendingReasoning = ""
    this.queuedSteers = []
    this.running = true
    this.reason = undefined
    this.approval = undefined
    this.approvalQueueSize = 0
    this.approvalInput = ""
    this.focusedToolId = undefined
    this.revealFocus = false
    this.scrollOffset = 0
  }

  insert(text: string): void {
    this.input = this.input.slice(0, this.cursor) + text + this.input.slice(this.cursor)
    this.cursor += text.length
    this.slashMenuIndex = 0
  }

  setInput(text: string): void {
    this.input = text
    this.cursor = text.length
    this.slashMenuIndex = 0
  }

  backspace(): void {
    if (this.cursor === 0) return
    const start = moveCursorLeft(this.input, this.cursor)
    this.input = this.input.slice(0, start) + this.input.slice(this.cursor)
    this.cursor = start
    this.slashMenuIndex = 0
  }

  delete(): void {
    if (this.cursor >= this.input.length) return
    const end = moveCursorRight(this.input, this.cursor)
    this.input = this.input.slice(0, this.cursor) + this.input.slice(end)
    this.slashMenuIndex = 0
  }

  moveCursor(offset: number): void {
    this.cursor = offset < 0
      ? moveCursorLeft(this.input, this.cursor)
      : moveCursorRight(this.input, this.cursor)
  }

  clearInput(): string {
    const value = this.input
    this.input = ""
    this.cursor = 0
    this.slashMenuIndex = 0
    return value
  }

  activeSlashCommands(): SlashCommandSpec[] {
    if (this.running || this.approval) return []
    return matchSlashCommands(this.input)
  }

  moveSlashSelection(delta: 1 | -1): void {
    const matches = this.activeSlashCommands()
    if (matches.length === 0) return
    this.slashMenuIndex = (this.slashMenuIndex + delta + matches.length) % matches.length
  }

  selectedSlashCommand(): SlashCommandSpec | undefined {
    const matches = this.activeSlashCommands()
    if (matches.length === 0) return undefined
    const clamped = Math.max(0, Math.min(this.slashMenuIndex, matches.length - 1))
    this.slashMenuIndex = clamped
    return matches[clamped]
  }

  toggleTool(id: string): void {
    if (this.expandedTools.has(id)) this.expandedTools.delete(id)
    else this.expandedTools.add(id)
  }

  collapseTools(): void {
    this.expandedTools.clear()
  }

  setSubagentTrace(toolCallId: string, trace: SubagentTraceSnapshot): void {
    this.subagentTraces.set(toolCallId, trace)
    this.subagentLoading.delete(toolCallId)
    this.subagentTraceVersion += 1
  }

  setSubagentLoading(toolCallId: string, loading: boolean): void {
    if (loading) this.subagentLoading.add(toolCallId)
    else this.subagentLoading.delete(toolCallId)
    this.subagentTraceVersion += 1
  }

  scrollToTop(): void {
    this.scrollOffset = Number.MAX_SAFE_INTEGER
  }

  scrollToBottom(): void {
    this.scrollOffset = 0
  }

  setApproval(request: ApprovalRequest | undefined, queueSize = request ? 1 : 0): void {
    this.approval = request
    this.approvalQueueSize = queueSize
    this.approvalInput = ""
    if (request) this.scrollToBottom()
  }

  setNotice(notice: string | undefined): void {
    this.notice = notice
  }

  setCompacting(notice: string | undefined): void {
    this.compactingNotice = notice
  }

  enqueueSteer(text: string): void {
    this.queuedSteers = [...this.queuedSteers, text]
  }

  consumeSteers(appliedTexts: readonly string[]): void {
    if (this.queuedSteers.length === 0 || appliedTexts.length === 0) return
    const remaining = [...this.queuedSteers]
    for (const applied of appliedTexts) {
      const idx = remaining.indexOf(applied)
      if (idx >= 0) remaining.splice(idx, 1)
    }
    this.queuedSteers = remaining
  }

  drainQueuedSteers(): string[] {
    const drained = [...this.queuedSteers]
    this.queuedSteers = []
    return drained
  }

  setContextUsage(usage: ContextUsageSnapshot | undefined): void {
    this.contextUsage = usage
  }

  clearApproval(): void {
    this.approval = undefined
    this.approvalQueueSize = 0
    this.approvalInput = ""
  }

  setApprovalInput(value: string): void {
    this.approvalInput = value
  }

  clearApprovalInput(): void {
    this.approvalInput = ""
  }

  recordApproval(callId: string, outcome: ApprovalOutcome): void {
    this.approvalDecisions.set(callId, outcome)
  }

  restoreApprovalDecisions(
    decisions: ReadonlyMap<string, { toolName: string; outcome: ApprovalOutcome }>,
  ): void {
    this.approvalDecisions.clear()
    for (const [callId, decision] of decisions) {
      this.approvalDecisions.set(callId, decision.outcome)
    }
  }

  /** 用独立的 SessionHistory（Layer 3）刷新会话区展示状态。 */
  syncHistory(history: readonly SessionHistoryItem[], entries: readonly LogEntry[] = []): void {
    const userMessages = history.filter(
      (item): item is Extract<SessionHistoryItem, { kind: "message" }> =>
        item.kind === "message" && item.message.role === "user",
    )
    const users = userMessages.length
    const lastUserText = userMessages.at(-1)?.message.role === "user"
      ? userMessages.at(-1)?.message.text
      : undefined
    const latestUserEntry = [...entries]
      .reverse()
      .find((entry) => entry.type === "user/message" && entry.surfaceOp === "append")
    const loggedThisSubmission = latestUserEntry?.type === "user/message"
      && latestUserEntry.seq > (this.pendingUserBaselineSeq ?? -1)
      && latestUserEntry.data.text === this.pendingUserText

    if (
      this.pendingUserText
      && (
        loggedThisSubmission
        || (
          this.pendingUserBaselineSeq === undefined
          && this.pendingUserBaseline !== undefined
          && users > this.pendingUserBaseline
          && lastUserText === this.pendingUserText
        )
      )
    ) {
      this.pendingUserText = ""
      this.pendingUserBaseline = undefined
      this.pendingUserBaselineSeq = undefined
    }
    this.userCount = users

    // 用最新 assistant/message 的 seq 判断是否入账，兼容压缩后消息数变化。
    const latestAssistantSeq = [...entries]
      .reverse()
      .find((entry) => entry.type === "assistant/message")?.seq
    if (latestAssistantSeq !== undefined && latestAssistantSeq > this.lastAssistantSeq) {
      this.pendingText = ""
      this.pendingReasoning = ""
      this.lastAssistantSeq = latestAssistantSeq
    }

    this.history = history
    this.startedToolIds.clear()
    for (const entry of entries) {
      if (entry.type === "tool/call") this.startedToolIds.add(entry.data.id)
    }
    const focusableIds = this.expandableIds()
    if (!this.focusedToolId || !focusableIds.includes(this.focusedToolId)) {
      this.focusedToolId = this.latestToolOrExpandableId()
    }
  }

  /** 返回最近一个工具调用 ID；若当前历史无工具调用，则回退到最后一个可展开项。 */
  latestToolOrExpandableId(): string | undefined {
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const item = this.history[i]
      if (item?.kind === "message" && item.message.role === "assistant" && item.message.toolCalls?.length) {
        return item.message.toolCalls.at(-1)?.id
      }
    }
    return this.expandableIds().at(-1)
  }

  /** 兼容测试与无 SessionHistory 场景：按传入消息列表包装为历史条目，entries 仅用于辅助元数据。 */
  sync(messages: readonly Message[], entries: readonly LogEntry[] = []): void {
    this.syncHistory(historyFromMessages(messages), entries)
  }

  /** 按界面出现顺序返回所有可折叠/展开条目的 ID（压缩摘要 + 思考块 + 工具调用）。 */
  expandableIds(): string[] {
    const ids: string[] = []
    this.history.forEach((item, index) => {
      if (item.kind === "compaction") {
        ids.push(item.id)
        return
      }
      const message = item.message
      if (message.role !== "assistant") return
      if (message.reasoning?.trim()) ids.push(thinkingToggleId(index))
      for (const call of message.toolCalls ?? []) ids.push(call.id)
    })
    return ids
  }

  append(delta: LlmDelta): void {
    if (!this.running) return
    if (delta.reasoning) this.pendingReasoning += delta.reasoning
    if (delta.text) this.pendingText += delta.text
  }

  /** 丢弃失败请求留下的流式草稿。 */
  discardPendingText(): void {
    this.pendingText = ""
    this.pendingReasoning = ""
  }

  finish(reason: TurnEndReason): void {
    this.running = false
    this.pendingText = ""
    this.pendingReasoning = ""
    this.reason = reason
  }

  /** 撤销上一轮后清理瞬态错误原因与已失效的工具展开/子轨迹缓存。 */
  applyUndo(previousReason: TurnEndReason | undefined): void {
    this.pendingUserText = ""
    this.pendingText = ""
    this.pendingReasoning = ""
    this.reason = previousReason
    this.lastAssistantSeq = -1
  }
}
