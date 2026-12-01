import type { ContextUsageSnapshot } from "../agent/service.js"
import type { SubagentTraceSnapshot } from "../subagents/types.js"
import { suggestAllowRule } from "../tools/permission-rules.js"
import {
  isUnifiedDiffResult,
  parseDiffStatsFromResult,
  renderInlineDiff,
} from "./diff-view.js"
import { thinkingToggleId, type TuiState } from "./state.js"
import { displayWidth, fitDisplayWidth, layoutInputLines, wrapLine, writeFrame } from "./terminal.js"
import type { TuiTheme } from "./theme.js"
import type { Message, ToolCall, ToolResult } from "../types.js"

const COLLAPSED_DIFF_PREVIEW_LINES = 8
const APPROVAL_DIFF_PREVIEW_LINES = 10
const SUBAGENT_RESULT_PREVIEW_LINES = 4
const SUBAGENT_DIFF_PREVIEW_LINES = 10
const SUBAGENT_ERROR_PREVIEW_LINES = 8
const LIVE_THINKING_TAIL_LINES = 12

/** 根据状态绘制内容区和固定底部操作栏。 */
export class TuiRenderer {
  private cachedContent?: {
    messages: readonly Message[]
    pendingUserText: string
    pendingText: string
    pendingReasoning: string
    running: boolean
    reason: TuiState["reason"]
    notice: string | undefined
    approval: TuiState["approval"]
    approvalPreviewDiff: string | undefined
    approvalQueueSize: number
    approvalInput: string
    approvalDecisions: string
    startedToolIds: string
    focusedToolId: string | undefined
    expandedTools: string
    subagentTraceVersion: number
    columns: number
    lines: string[]
  }

  constructor(
    private readonly write: (text: string) => void,
    private readonly theme: TuiTheme,
    private readonly rows: () => number = () => 24,
    private readonly columns: () => number = () => 80,
  ) {}

  render(state: TuiState): void {
    const columns = this.columns()
    const totalRows = this.rows()
    const lines = this.contentLines(state)
    const separator = this.theme.muted("─".repeat(Math.max(1, columns)))

    const slashMatches = state.activeSlashCommands()
    const maxInputRows = Math.max(1, Math.min(8, Math.floor(totalRows / 2)))
    const inputLayout = layoutInputLines(state.input, state.cursor, columns, maxInputRows)
    let footer: string[]
    let cursorRowOffset: number
    let cursorColumn: number

    if (state.approval) {
      const suggested = suggestAllowRule(state.approval.toolName, state.approval.arguments)
      const approvalHint = suggested
        ? "Ctrl+E expand  Y allow once  A always allow  N reject  Esc / Ctrl+C cancel"
        : "Ctrl+E expand  Y + Enter allow once  N + Enter reject  Esc / Ctrl+C cancel"
      footer = [
        this.theme.warning(
          fitDisplayWidth(approvalHint, columns).trimEnd(),
        ),
        separator,
        "> " + state.approvalInput,
        separator,
      ]
      cursorRowOffset = 3
      cursorColumn = Math.min(columns, 3 + displayWidth(state.approvalInput))
    } else if (slashMatches.length > 0) {
      const selectedIdx = Math.max(0, Math.min(state.slashMenuIndex, slashMatches.length - 1))
      state.slashMenuIndex = selectedIdx
      const maxMenuItems = Math.max(1, Math.min(8, totalRows - 5 - inputLayout.lines.length))
      const startIdx = Math.max(0, Math.min(selectedIdx, slashMatches.length - maxMenuItems))
      const visibleCmds = slashMatches.slice(startIdx, startIdx + maxMenuItems)
      const nameColWidth = Math.max(14, ...SLASH_NAME_WIDTHS(visibleCmds)) + 2

      const menuLines = visibleCmds.map((cmd, offset) => {
        const isSelected = startIdx + offset === selectedIdx
        const marker = isSelected ? "> " : "  "
        const paddedName = cmd.name.padEnd(nameColWidth, " ")
        const raw = ` ${marker}${paddedName}${cmd.description}`
        if (isSelected) {
          return this.theme.selected(
            this.theme.assistant(` ${marker}${paddedName}`) +
            fitDisplayWidth(cmd.description, Math.max(0, columns - displayWidth(` ${marker}${paddedName}`))),
          )
        }
        return fitDisplayWidth(raw, columns)
      })
      const remaining = slashMatches.length - (startIdx + visibleCmds.length)
      if (remaining > 0) {
        menuLines.push(this.theme.muted(`   ↓ ${remaining} more`))
      }

      footer = [
        separator,
        ...inputLayout.lines,
        separator,
        ...menuLines,
      ]
      cursorRowOffset = 2 + inputLayout.cursorRow
      cursorColumn = inputLayout.cursorCol
    } else {
      footer = [
        this.theme.muted(
          fitDisplayWidth("Tab tools  Ctrl+E expand  Enter submit  Up/Down scroll  Ctrl+C cancel  Esc sessions  /help commands", columns).trimEnd(),
        ),
        separator,
        ...inputLayout.lines,
        separator,
      ]
      if (state.contextUsage) {
        footer.push(formatContextStatusBar(state.contextUsage, columns, this.theme))
      }
      cursorRowOffset = 3 + inputLayout.cursorRow
      cursorColumn = inputLayout.cursorCol
    }

    const height = Math.max(1, totalRows - footer.length)
    const maxOffset = Math.max(0, lines.length - height)
    state.scrollOffset = Math.min(state.scrollOffset, maxOffset)
    const start = Math.max(0, lines.length - height - state.scrollOffset)
    const visible = lines.slice(start, start + height)
    while (visible.length < height) visible.push("")

    const row = Math.max(1, height + cursorRowOffset)
    const cursorControl = `\x1b[${row};${cursorColumn}H\x1b[?25h`
    writeFrame(this.write, [...visible, ...footer], cursorControl)
  }

  private contentLines(state: TuiState): string[] {
    const columns = this.columns()
    const expandedTools = [...state.expandedTools].sort().join("\0")
    const approvalDecisions = [...state.approvalDecisions]
      .map(([id, outcome]) => id + ":" + outcome)
      .join("\0")
    const startedToolIds = [...state.startedToolIds].sort().join("\0")
    const cached = this.cachedContent
    if (cached
      && cached.messages === state.messages
      && cached.pendingUserText === state.pendingUserText
      && cached.pendingText === state.pendingText
      && cached.pendingReasoning === state.pendingReasoning
      && cached.running === state.running
      && cached.reason === state.reason
      && cached.notice === state.notice
      && cached.approval === state.approval
      && cached.approvalPreviewDiff === state.approval?.previewDiff
      && cached.approvalQueueSize === state.approvalQueueSize
      && cached.approvalInput === state.approvalInput
      && cached.approvalDecisions === approvalDecisions
      && cached.startedToolIds === startedToolIds
      && cached.focusedToolId === state.focusedToolId
      && cached.expandedTools === expandedTools
      && cached.subagentTraceVersion === state.subagentTraceVersion
      && cached.columns === columns) {
      return cached.lines
    }

    const lines = this.contentBlocks(state).flat()
    this.cachedContent = {
      messages: state.messages,
      pendingUserText: state.pendingUserText,
      pendingText: state.pendingText,
      pendingReasoning: state.pendingReasoning,
      running: state.running,
      reason: state.reason,
      notice: state.notice,
      approval: state.approval,
      approvalPreviewDiff: state.approval?.previewDiff,
      approvalQueueSize: state.approvalQueueSize,
      approvalInput: state.approvalInput,
      approvalDecisions,
      startedToolIds,
      focusedToolId: state.focusedToolId,
      expandedTools,
      subagentTraceVersion: state.subagentTraceVersion,
      columns,
      lines,
    }
    return lines
  }

  private contentBlocks(state: TuiState): string[][] {
    const resultByCall = new Map(
      state.messages
        .filter((message) => message.role === "tool")
        .map((message) => [message.toolCallId, message] as const),
    )
    const blocks: string[][] = []
    let assistantBlock: string[] | undefined
    let assistantStarted = false
    for (let messageIndex = 0; messageIndex < state.messages.length; messageIndex += 1) {
      const message = state.messages[messageIndex]!
      if (message.role === "user") {
        blocks.push([
          this.theme.warning("user:"),
          ...this.wrapBlock(message.text),
        ])
        assistantBlock = undefined
        assistantStarted = false
      } else if (message.role === "assistant") {
        const hasReasoning = Boolean(message.reasoning?.trim())
        const hasText = Boolean(message.text?.trim())
        const hasTools = Boolean(message.toolCalls?.length)
        const hasUsage = Boolean(message.usage)
        if (!assistantStarted && (hasReasoning || hasText || hasTools || hasUsage)) {
          assistantBlock = []
          blocks.push(assistantBlock)
          if (hasReasoning || hasText || hasTools) assistantBlock.push(this.theme.assistant("assistant:"))
        }
        if (hasReasoning || hasText || hasTools || hasUsage) {
          assistantStarted = true
        }
        if (!assistantBlock) continue
        if (hasReasoning && message.reasoning) {
          const toggleId = thinkingToggleId(messageIndex)
          const expanded = state.expandedTools.has(toggleId)
          const focused = state.focusedToolId === toggleId
          const trimmed = message.reasoning.trim()
          const label = `${expanded ? "v" : ">"} thinking (${trimmed.length} chars)`
          if (focused) {
            const width = this.columns()
            const padding = Math.max(0, width - displayWidth(label))
            assistantBlock.push(this.theme.selected(this.theme.muted(label) + " ".repeat(padding)))
          } else {
            assistantBlock.push(this.theme.muted(label))
          }
          if (expanded) {
            this.pushMutedIndented(assistantBlock, trimmed)
          }
        }
        if (hasText) assistantBlock.push(...this.wrapBlock(message.text))
        for (const call of message.toolCalls ?? []) {
          const result = resultByCall.get(call.id)
          const outcome = state.approvalDecisions.get(call.id)
          const expanded = state.expandedTools.has(call.id)
          const focused = state.focusedToolId === call.id
          const status = outcome && outcome !== "allowed-once"
            ? outcome
            : result
              ? (result.isError ? "error" : "done")
              : state.startedToolIds.has(call.id)
                ? (state.running ? "running" : "interrupted")
                : "pending"

          if (call.name === "delegate") {
            this.renderSubagentCall(
              assistantBlock,
              call,
              result,
              outcome,
              status,
              expanded,
              focused,
              state.subagentTraces.get(call.id),
              state.subagentLoading.has(call.id),
            )
            continue
          }

          const marker = (expanded ? "v" : ">") + " tool: " + call.name
          const maxDetailWidth = Math.max(
            0,
            this.columns() - displayWidth(marker) - status.length - 5,
          )
          const headerDetail = buildToolHeaderDetail(call, result, maxDetailWidth)
          const toolLine = marker
            + (headerDetail.plain ? " " + headerDetail.plain : "")
            + " [" + status + "]"
          const paintedDetail = headerDetail.plain
            ? " " + this.paintToolHeaderDetail(headerDetail)
            : ""
          if (focused) {
            const width = this.columns()
            const padding = Math.max(0, width - displayWidth(toolLine))
            const selectedLine = this.theme.tool(marker)
              + paintedDetail
              + " "
              + this.theme.muted("[" + status + "]")
              + " ".repeat(padding)
            assistantBlock.push(this.theme.selected(selectedLine))
          } else {
            assistantBlock.push(
              this.theme.tool(marker)
              + paintedDetail
              + " "
              + this.theme.muted("[" + status + "]"),
            )
          }
          if (outcome && outcome !== "allowed-once") {
            const paint = outcome === "rejected" || outcome === "cancelled"
              ? this.theme.warning
              : this.theme.error
            assistantBlock.push(...this.wrapBlock("Approval " + outcome).map(paint))
          }
          const hasFileDiff =
            (call.name === "edit" || call.name === "write") &&
            result !== undefined &&
            !result.isError &&
            isUnifiedDiffResult(result.text)
          if (hasFileDiff && result) {
            assistantBlock.push(
              ...renderInlineDiff(result.text, this.theme, {
                columns: this.columns(),
                indent: "  ",
                ...(expanded
                  ? {}
                  : {
                      maxLines: COLLAPSED_DIFF_PREVIEW_LINES,
                      expandHint: "Ctrl+E to expand",
                    }),
              }),
            )
          } else if (expanded) {
            assistantBlock.push(...this.wrapBlock(call.arguments))
            if (result) {
              const paint = result.isError ? this.theme.error : this.theme.result
              // 先折行再逐行着色，防止 ANSI 颜色跨行泄漏。
              assistantBlock.push(...this.wrapBlock(result.text).map(paint))
            }
          }
        }
        if (message.usage) {
          const values = [
            message.usage.inputTokens === undefined ? undefined : "input " + message.usage.inputTokens,
            message.usage.cachedInputTokens === undefined ? undefined : "cached " + message.usage.cachedInputTokens,
            message.usage.outputTokens === undefined ? undefined : "output " + message.usage.outputTokens,
            message.usage.totalTokens === undefined ? undefined : "total " + message.usage.totalTokens,
          ].filter((value): value is string => value !== undefined)
          if (values.length) assistantBlock.push(this.theme.muted("(Tokens: " + values.join(", ") + ")"))
        }
      }
    }
    if (state.pendingUserText) {
      blocks.push([
        this.theme.warning("user:"),
        ...this.wrapBlock(state.pendingUserText),
      ])
      assistantBlock = undefined
      assistantStarted = false
    }
    const hasPendingReasoning = Boolean(state.pendingReasoning.trim())
    const hasPendingText = Boolean(state.pendingText.trim())
    if (hasPendingReasoning || hasPendingText) {
      if (!assistantStarted) {
        assistantBlock = [this.theme.assistant("assistant:")]
        blocks.push(assistantBlock)
        assistantStarted = true
      }
      if (hasPendingReasoning && assistantBlock) {
        assistantBlock.push(this.theme.muted(`thinking... (${state.pendingReasoning.trim().length} chars)`))
        this.pushMutedIndented(assistantBlock, state.pendingReasoning.trim(), LIVE_THINKING_TAIL_LINES)
      }
      if (hasPendingText && assistantBlock) {
        assistantBlock.push(...this.wrapBlock(state.pendingText))
      }
    }
    if (!state.running) {
      if (state.notice) blocks.push(this.wrapBlock(state.notice).map(this.theme.warning))
      if (state.reason?.kind === "error") blocks.push([this.theme.error("error: " + state.reason.error)])
      if (state.reason?.kind === "aborted" || state.reason?.kind === "blocked") {
        blocks.push([this.theme.warning(state.reason.kind + ": " + state.reason.reason)])
      }
      if (state.reason?.kind === "max-tokens") blocks.push([this.theme.warning("Stopped: output token limit reached.")])
    }
    if (state.approval) {
      const origin = state.approval.subagentName ? `[${state.approval.subagentName}] ` : ""
      const queueHint = state.approvalQueueSize > 1 ? ` (1/${state.approvalQueueSize})` : ""
      const approvalBlock = [
        this.theme.warning(`Approval required${queueHint}: ${origin}${state.approval.toolName}`),
        ...this.wrapBlock(state.approval.reason).map(this.theme.muted),
      ]
      if (state.approval.previewDiff) {
        const approvalExpanded = state.expandedTools.has(state.approval.callId)
        approvalBlock.push(
          ...renderInlineDiff(state.approval.previewDiff, this.theme, {
            columns: this.columns(),
            indent: "  ",
            ...(approvalExpanded
              ? {}
              : {
                  maxLines: APPROVAL_DIFF_PREVIEW_LINES,
                  expandHint: "Ctrl+E to expand",
                }),
          }),
        )
      } else if (state.approval.arguments) {
        approvalBlock.push(...this.wrapBlock(state.approval.arguments.slice(0, 400)))
      }
      const suggested = suggestAllowRule(state.approval.toolName, state.approval.arguments)
      if (suggested) {
        approvalBlock.push(this.theme.muted(`Always allow rule (A + Enter): ${suggested}`))
      }
      blocks.push(approvalBlock)
    }
    return blocks
  }

  private renderSubagentCall(
    target: string[],
    call: ToolCall,
    result: ToolResult | undefined,
    outcome: string | undefined,
    status: string,
    expanded: boolean,
    focused: boolean,
    trace: SubagentTraceSnapshot | undefined,
    loading: boolean,
  ): void {
    const parsed = parseDelegateArgs(call.arguments)
    const subagentName = trace?.name ?? parsed.name ?? "Subagent"
    const summaryLabel = formatSubagentStatus(status, trace)
    const marker = (expanded ? "v" : ">") + " subagent: " + subagentName
    const toolLine = marker + " [" + summaryLabel + "]"

    if (focused) {
      const width = this.columns()
      const padding = Math.max(0, width - displayWidth(toolLine))
      const selectedLine = this.theme.tool(marker)
        + " "
        + this.theme.muted("[" + summaryLabel + "]")
        + " ".repeat(padding)
      target.push(this.theme.selected(selectedLine))
    } else {
      target.push(this.theme.tool(marker) + " " + this.theme.muted("[" + summaryLabel + "]"))
    }

    if (outcome && outcome !== "allowed-once") {
      const paint = outcome === "rejected" || outcome === "cancelled"
        ? this.theme.warning
        : this.theme.error
      target.push(...this.wrapBlock("Approval " + outcome).map(paint))
    }

    if (!expanded) return

    const pushNested = (text: string, paint?: (line: string) => string, extraIndent = "") => {
      const prefixRaw = "  │ " + extraIndent
      const contentWidth = Math.max(1, this.columns() - displayWidth(prefixRaw))
      const prefix = this.theme.muted("  │ ") + extraIndent
      for (const rawLine of text.split(/\r?\n/)) {
        for (const wrapped of wrapLine(rawLine, contentWidth)) {
          target.push(prefix + (paint ? paint(wrapped) : wrapped))
        }
      }
    }

    if (parsed.prompt) {
      pushNested("task: " + parsed.prompt, this.theme.muted)
    } else if (!trace) {
      pushNested(call.arguments, this.theme.muted)
    }

    if (loading && !trace) {
      pushNested("Loading subagent transcript...", this.theme.muted)
      return
    }

    if (!trace) {
      if (result) {
        const paint = result.isError ? this.theme.error : this.theme.result
        pushNested(result.text, paint)
      }
      return
    }

    pushNested("session: " + trace.childSessionId, this.theme.muted)

    const childResults = new Map(
      trace.messages
        .filter((msg): msg is ToolResult => msg.role === "tool")
        .map((msg) => [msg.toolCallId, msg] as const),
    )
    const startedSet = new Set(trace.startedToolIds)

    for (const msg of trace.messages) {
      if (msg.role !== "assistant") continue
      const hasText = Boolean(msg.text?.trim())
      const hasTools = Boolean(msg.toolCalls?.length)
      if (!hasText && !hasTools) continue

      if (hasText) {
        pushNested("assistant:", this.theme.assistant)
        pushNested(msg.text, undefined, "  ")
      }
      for (const subCall of msg.toolCalls ?? []) {
        const subResult = childResults.get(subCall.id)
        const subStatus = subResult
          ? (subResult.isError ? "error" : "done")
          : startedSet.has(subCall.id)
            ? (trace.status === "running" ? "running" : "interrupted")
            : "pending"
        const argHint = summarizeToolArgs(subCall.name, subCall.arguments)
        const header = argHint
          ? `• ${subCall.name} [${subStatus}] ${argHint}`
          : `• ${subCall.name} [${subStatus}]`
        pushNested(header, this.theme.tool)

        if (subResult) {
          const isDiff = !subResult.isError && isUnifiedDiffResult(subResult.text)
          const maxLines = subResult.isError
            ? SUBAGENT_ERROR_PREVIEW_LINES
            : isDiff
              ? SUBAGENT_DIFF_PREVIEW_LINES
              : SUBAGENT_RESULT_PREVIEW_LINES
          const { text: preview, omittedLines } = truncatePreviewLines(subResult.text, maxLines)
          if (preview) {
            if (isDiff) {
              for (const diffLine of preview.split(/\r?\n/)) {
                pushNested(diffLine, this.diffLinePainter(diffLine), "  ")
              }
            } else {
              pushNested(
                preview,
                subResult.isError ? this.theme.error : this.theme.result,
                "  ",
              )
            }
          }
          if (omittedLines > 0) {
            pushNested(`… (+${omittedLines} more lines)`, this.theme.muted, "  ")
          }
        }
      }
    }

    if (trace.pendingText.trim()) {
      pushNested("assistant:", this.theme.assistant)
      pushNested(trace.pendingText, undefined, "  ")
    }
    if (trace.error) {
      pushNested("error: " + trace.error, this.theme.error)
    }
    if (result?.isError && !trace.error) {
      pushNested(result.text, this.theme.error)
    }
  }

  private pushMutedIndented(target: string[], text: string, maxTailLines?: number): void {
    const prefixRaw = "  │ "
    const contentWidth = Math.max(1, this.columns() - displayWidth(prefixRaw))
    const wrappedLines: string[] = []
    for (const rawLine of text.split(/\r?\n/)) {
      for (const wrapped of wrapLine(rawLine, contentWidth)) {
        wrappedLines.push(wrapped)
      }
    }
    const visible = maxTailLines && wrappedLines.length > maxTailLines
      ? wrappedLines.slice(-maxTailLines)
      : wrappedLines
    if (maxTailLines && wrappedLines.length > maxTailLines) {
      target.push(this.theme.muted(`  │ … (${wrappedLines.length - maxTailLines} earlier lines)`))
    }
    for (const line of visible) {
      target.push(this.theme.muted(prefixRaw + line))
    }
  }

  private wrapBlock(text: string): string[] {
    const width = Math.max(1, this.columns())
    return text.split(/\r?\n/).flatMap((line) => wrapLine(line, width))
  }

  private paintToolHeaderDetail(detail: ToolHeaderDetail): string {
    if (!detail.stats) {
      return this.theme.muted(detail.plain)
    }
    const pathPart = detail.path ? this.theme.muted(detail.path) + " " : ""
    const statsPart = this.theme.muted("(")
      + this.theme.success(`+${detail.stats.added}`)
      + " "
      + this.theme.error(`-${detail.stats.removed}`)
      + this.theme.muted(")")
    return pathPart + statsPart
  }

  private diffLinePainter(rawLine: string): (text: string) => string {
    if (rawLine.startsWith("@@")) return this.theme.assistant
    if (rawLine.startsWith("---") || rawLine.startsWith("+++")) return this.theme.muted
    if (rawLine.startsWith("+")) return this.theme.diffAdd
    if (rawLine.startsWith("-")) return this.theme.diffRemove
    if (/^(Created|Updated|Edited) .+ \(\+\d+ -\d+\)$/.test(rawLine)) {
      return this.theme.muted
    }
    return this.theme.result
  }
}

type ToolHeaderDetail = {
  plain: string
  path?: string
  stats?: { added: number; removed: number }
}

function buildToolHeaderDetail(
  call: ToolCall,
  result: ToolResult | undefined,
  maxWidth: number,
): ToolHeaderDetail {
  if (maxWidth < 6) return { plain: "" }
  const hint = summarizeToolArgs(call.name, call.arguments)
  const stats = (call.name === "edit" || call.name === "write") && result && !result.isError
    ? parseDiffStatsFromResult(result.text)
    : undefined

  if (stats) {
    const statsRaw = `(+${stats.added} -${stats.removed})`
    if (displayWidth(statsRaw) > maxWidth) return { plain: "" }
    if (!hint) {
      return { plain: statsRaw, stats }
    }
    const availForPath = maxWidth - displayWidth(statsRaw) - 1
    if (availForPath < 4) {
      return { plain: statsRaw, stats }
    }
    const trimmedPath = displayWidth(hint) > availForPath
      ? fitDisplayWidth(hint, Math.max(1, availForPath - 1)).trimEnd() + "…"
      : hint
    return {
      plain: `${trimmedPath} ${statsRaw}`,
      path: trimmedPath,
      stats,
    }
  }

  if (!hint) return { plain: "" }
  const trimmed = displayWidth(hint) > maxWidth
    ? fitDisplayWidth(hint, Math.max(1, maxWidth - 1)).trimEnd() + "…"
    : hint
  return { plain: trimmed }
}

function parseDelegateArgs(raw: string): { name?: string; prompt?: string } {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    return {
      name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : undefined,
      prompt: typeof obj.prompt === "string" && obj.prompt.trim() ? obj.prompt.trim() : undefined,
    }
  } catch {
    return {}
  }
}

function formatSubagentStatus(
  fallbackStatus: string,
  trace: SubagentTraceSnapshot | undefined,
): string {
  if (!trace) return fallbackStatus
  const subCalls = trace.messages.flatMap((msg) =>
    msg.role === "assistant" ? msg.toolCalls ?? [] : [],
  )
  const completedIds = new Set(
    trace.messages
      .filter((msg): msg is ToolResult => msg.role === "tool")
      .map((msg) => msg.toolCallId),
  )
  const startedIds = new Set(trace.startedToolIds)
  const activeCall = trace.status === "running"
    ? [...subCalls].reverse().find((call) => startedIds.has(call.id) && !completedIds.has(call.id))
    : undefined

  const baseStatus = trace.status === "completed" ? "done" : trace.status
  const parts = [baseStatus]
  if (subCalls.length > 0) {
    parts.push(`${subCalls.length} ${subCalls.length === 1 ? "tool" : "tools"}`)
  }
  if (activeCall) {
    parts.push(activeCall.name)
  }
  return parts.join(" · ")
}

function summarizeToolArgs(toolName: string, rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      const pick = (key: string) =>
        typeof obj[key] === "string" && obj[key].trim() ? obj[key].trim() : undefined
      const hint = toolName === "bash"
        ? pick("command")
        : toolName === "grep" || toolName === "glob"
          ? pick("pattern")
          : pick("path") ?? pick("file_path") ?? pick("job_id")
      if (hint) {
        const oneLine = hint.replace(/\s+/g, " ")
        return oneLine.length > 72 ? oneLine.slice(0, 69) + "..." : oneLine
      }
    }
  } catch {
    // fall through to compact raw fallback
  }
  const compact = rawArgs.replace(/\s+/g, " ").trim()
  if (!compact || compact === "{}") return ""
  return compact.length > 72 ? compact.slice(0, 69) + "..." : compact
}

function truncatePreviewLines(
  text: string,
  maxLines: number,
): { text: string; omittedLines: number } {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop()
  if (lines.length <= maxLines) {
    return { text: lines.join("\n"), omittedLines: 0 }
  }
  return {
    text: lines.slice(0, maxLines).join("\n"),
    omittedLines: lines.length - maxLines,
  }
}

function SLASH_NAME_WIDTHS(commands: ReadonlyArray<{ name: string }>): number[] {
  return commands.map((cmd) => cmd.name.length)
}

export function formatTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens))
  if (safe < 1000) return String(safe)
  if (safe < 100_000) {
    const scaled = (safe / 1000).toFixed(1)
    return (scaled.endsWith(".0") ? scaled.slice(0, -2) : scaled) + "k"
  }
  return `${Math.round(safe / 1000)}k`
}

/** 渲染底部单行上下文进度条：模型 · 思考强度   [████░░░░░░] 38% (24.8k/65.5k · cache 82%) */
export function formatContextStatusBar(
  usage: ContextUsageSnapshot,
  columns: number,
  theme: TuiTheme,
): string {
  const barWidth = 10
  const clampedRatio = Math.max(0, Math.min(1, usage.ratio))
  const filled = Math.round(clampedRatio * barWidth)
  const bar = `[${"█".repeat(filled)}${"░".repeat(barWidth - filled)}]`
  const pct = `${Math.min(999, Math.round(usage.ratio * 100))}%`
  const usedPrefix = usage.baselineKind === "estimated" ? "~" : ""
  const counts = `${usedPrefix}${formatTokenCount(usage.usedTokens)}/${formatTokenCount(usage.contextWindow)}`
  const cachePart = usage.cacheHitRatio !== undefined
    ? ` · cache ${Math.round(usage.cacheHitRatio * 100)}%`
    : ""
  const detailText = `(${counts}${cachePart})`
  const barText = `${bar} ${pct}`

  const paintPressure = usage.ratio >= 0.8
    ? theme.error
    : usage.ratio >= 0.6
      ? theme.warning
      : theme.success

  const modelLabel = usage.model && usage.model !== "(not selected)"
    ? usage.model
    : usage.provider
  const leftRaw = [modelLabel, usage.effort, usage.approvalMode, usage.sandboxLabel]
    .filter((part): part is string => Boolean(part))
    .join(" · ")
  const rightRaw = `${barText} ${detailText}`

  const rightWidth = displayWidth(rightRaw)
  if (columns <= rightWidth) {
    return paintPressure(fitDisplayWidth(barText, columns).trimEnd())
  }

  const maxLeftWidth = columns - rightWidth - 3
  if (maxLeftWidth <= 0) {
    return `${paintPressure(barText)} ${theme.muted(detailText)}`
  }
  const leftTrimmed = displayWidth(leftRaw) > maxLeftWidth
    ? fitDisplayWidth(leftRaw, maxLeftWidth).trimEnd()
    : leftRaw
  return `${theme.muted(leftTrimmed)}   ${paintPressure(barText)} ${theme.muted(detailText)}`
}
