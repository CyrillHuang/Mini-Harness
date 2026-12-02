import type { ContextUsageSnapshot } from "../agent/service.js"
import type { SessionHistoryItem } from "../session/history.js"
import type { SubagentTraceSnapshot } from "../subagents/types.js"
import { suggestAllowRule } from "../tools/permission-rules.js"
import {
  isUnifiedDiffResult,
  parseDiffStatsFromResult,
  renderInlineDiff,
} from "./diff-view.js"
import { renderMarkdownLines } from "./markdown.js"
import { thinkingToggleId, type TuiState } from "./state.js"
import { displayWidth, fitDisplayWidth, layoutInputLines, wrapLine, writeFrame } from "./terminal.js"
import type { TuiTheme } from "./theme.js"
import type { ToolCall, ToolResult } from "../types.js"

const COLLAPSED_DIFF_PREVIEW_LINES = 8
const APPROVAL_DIFF_PREVIEW_LINES = 10
const SUBAGENT_RESULT_PREVIEW_LINES = 4
const SUBAGENT_DIFF_PREVIEW_LINES = 10
const SUBAGENT_ERROR_PREVIEW_LINES = 8
const LIVE_THINKING_TAIL_LINES = 12

/** 根据状态绘制内容区和固定底部操作栏。 */
export class TuiRenderer {
  private cachedContent?: {
    history: readonly SessionHistoryItem[]
    pendingUserText: string
    pendingText: string
    pendingReasoning: string
    running: boolean
    reason: TuiState["reason"]
    notice: string | undefined
    compactingNotice: string | undefined
    queuedSteers: string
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
    focusLines: Map<string, { start: number; end: number }>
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
    const { lines, focusLines } = this.contentLayout(state)

    const slashMatches = state.activeSlashCommands()
    const maxInputRows = Math.max(1, Math.min(8, Math.floor(totalRows / 2)))
    const innerColumns = Math.max(4, columns - 4)
    const inputLayout = layoutInputLines(
      state.input,
      state.cursor,
      innerColumns,
      maxInputRows,
      "❯ ",
      "  ",
    )
    let footer: string[]
    let cursorRowOffset: number
    let cursorColumn: number
    let resolvedStart: number | undefined

    if (state.approval) {
      const suggested = suggestAllowRule(state.approval.toolName, state.approval.arguments)
      const approvalHints: ReadonlyArray<[string, string]> = suggested
        ? [
            ["Y", "allow"],
            ["A", "always"],
            ["N", "reject"],
            ["Ctrl+E", "diff"],
            ["Esc", "cancel"],
          ]
        : [
            ["Y+Enter", "allow"],
            ["N+Enter", "reject"],
            ["Ctrl+E", "diff"],
            ["Esc", "cancel"],
          ]
      const topBorder = buildComposerTopBorder(
        columns,
        this.theme,
        { text: "Approval", paint: this.theme.borderAccent },
        approvalHints,
        this.theme.borderAccent,
      )
      const promptRaw = "❯ "
      const inputRaw = state.approvalInput
      const placeholderRaw = inputRaw
        ? ""
        : suggested
          ? "Press y / a / n, then Enter"
          : "Press y or n, then Enter"
      const innerAvail = Math.max(0, columns - 4 - displayWidth(promptRaw))
      const shownPlaceholder = placeholderRaw
        ? fitDisplayWidth(placeholderRaw, innerAvail).trimEnd()
        : ""
      const usedInner = displayWidth(promptRaw) + displayWidth(inputRaw || shownPlaceholder)
      const rightPad = " ".repeat(Math.max(0, columns - 4 - usedInner))
      const middleRow =
        this.theme.borderAccent("│ ")
        + this.theme.borderAccent(promptRaw)
        + (inputRaw
          ? this.theme.inputText(inputRaw)
          : this.theme.placeholder(shownPlaceholder))
        + rightPad
        + this.theme.borderAccent(" │")
      const bottomBorder = this.theme.borderAccent(
        "╰" + "─".repeat(Math.max(0, columns - 2)) + "╯",
      )
      footer = [topBorder, middleRow, bottomBorder]
      cursorRowOffset = 2
      cursorColumn = Math.min(Math.max(1, columns - 2), 5 + displayWidth(state.approvalInput))
    } else if (slashMatches.length > 0) {
      const selectedIdx = Math.max(0, Math.min(state.slashMenuIndex, slashMatches.length - 1))
      state.slashMenuIndex = selectedIdx
      const maxMenuItems = Math.max(1, Math.min(8, totalRows - 4 - inputLayout.lines.length))
      const startIdx = Math.max(0, Math.min(selectedIdx, slashMatches.length - maxMenuItems))
      const visibleCmds = slashMatches.slice(startIdx, startIdx + maxMenuItems)
      const nameColWidth = Math.max(13, ...SLASH_NAME_WIDTHS(visibleCmds)) + 2

      const menuLines = visibleCmds.map((cmd, offset) => {
        const isSelected = startIdx + offset === selectedIdx
        const paddedName = cmd.name.padEnd(nameColWidth, " ")
        const prefixWidth = 3 + displayWidth(paddedName)
        const availDesc = Math.max(0, columns - prefixWidth - 1)
        const desc = fitDisplayWidth(cmd.description, availDesc).trimEnd()
        const used = prefixWidth + displayWidth(desc)
        const trailingPad = " ".repeat(Math.max(0, columns - used))
        if (isSelected) {
          return this.theme.menuSelectedRow(" ▎ ", paddedName, desc, trailingPad)
        }
        return "   " + this.theme.menuCmd(paddedName) + this.theme.subtle(desc)
      })
      const remaining = slashMatches.length - (startIdx + visibleCmds.length)
      if (remaining > 0) {
        menuLines.push(this.theme.subtle(`   ↓ ${remaining} more`))
      }

      const menuHints: ReadonlyArray<[string, string]> = [
        ["↑↓", "navigate"],
        ["Tab", "complete"],
        ["Enter", "run"],
        ["Esc", "close"],
      ]
      const topBorder = buildComposerTopBorder(
        columns,
        this.theme,
        { text: `Commands ${selectedIdx + 1}/${slashMatches.length}`, paint: this.theme.tool },
        menuHints,
        this.theme.border,
      )
      const boxedInput = this.renderBoxedInputRows(inputLayout.lines, state, columns)
      const bottomBorder = this.theme.border(
        "╰" + "─".repeat(Math.max(0, columns - 2)) + "╯",
      )

      footer = [
        topBorder,
        ...boxedInput,
        bottomBorder,
        ...menuLines,
      ]
      cursorRowOffset = 2 + inputLayout.cursorRow
      cursorColumn = Math.min(Math.max(1, columns - 2), 2 + inputLayout.cursorCol)
    } else {
      const footerHeight = 2 + inputLayout.lines.length + (state.contextUsage ? 1 : 0)
      resolvedStart = this.resolveScrollOffset(
        state,
        lines,
        focusLines,
        Math.max(1, totalRows - footerHeight),
      )
      const scrolledUp = state.scrollOffset > 0
      const idleHints: ReadonlyArray<[string, string]> = state.running
        ? (state.input.trim().length > 0
            ? [["Enter", "steer"], ["Ctrl+C", "stop"], ["Up/Down", "scroll"]]
            : scrolledUp
              ? [["Enter", "bottom"], ["Ctrl+C", "stop"], ["Up/Down", "scroll"]]
              : [["Enter", "steer"], ["Ctrl+C", "stop"], ["Up/Down", "scroll"]])
        : [
            ["Tab/Shift+Tab", "focus"],
            ["Ctrl+E", "expand"],
            ["Esc", "sessions"],
            ["/help", "commands"],
          ]
      const leftBadge = state.compactingNotice
        ? {
            text: state.compactingNotice.startsWith("Compacting")
              ? "● Compacting context…"
              : "● Auto-compacting context…",
            paint: this.theme.borderAccent,
          }
        : state.running
          ? { text: "● working…", paint: this.theme.tool }
          : scrolledUp
            ? { text: "↓ Enter to bottom", paint: this.theme.borderAccent }
            : undefined
      const topBorder = buildComposerTopBorder(
        columns,
        this.theme,
        leftBadge,
        idleHints,
        this.theme.border,
      )
      const boxedInput = this.renderBoxedInputRows(inputLayout.lines, state, columns)
      const bottomBorder = this.theme.border(
        "╰" + "─".repeat(Math.max(0, columns - 2)) + "╯",
      )

      footer = [
        topBorder,
        ...boxedInput,
        bottomBorder,
      ]
      if (state.contextUsage) {
        footer.push(formatContextStatusBar(state.contextUsage, columns, this.theme))
      }
      cursorRowOffset = 2 + inputLayout.cursorRow
      cursorColumn = Math.min(Math.max(1, columns - 2), 2 + inputLayout.cursorCol)
    }

    const height = Math.max(1, totalRows - footer.length)
    const start = resolvedStart ?? this.resolveScrollOffset(state, lines, focusLines, height)
    const visible = lines.slice(start, start + height)
    while (visible.length < height) visible.push("")

    const row = Math.max(1, height + cursorRowOffset)
    const cursorControl = `\x1b[${row};${cursorColumn}H\x1b[?25h`
    writeFrame(this.write, [...visible, ...footer], cursorControl)
  }

  private resolveScrollOffset(
    state: TuiState,
    lines: readonly string[],
    focusLines: ReadonlyMap<string, { start: number; end: number }>,
    height: number,
  ): number {
    const maxOffset = Math.max(0, lines.length - height)
    state.scrollOffset = Math.min(state.scrollOffset, maxOffset)

    if (state.revealFocus) {
      state.revealFocus = false
      const range = state.focusedToolId ? focusLines.get(state.focusedToolId) : undefined
      if (range && maxOffset > 0) {
        const currentStart = Math.max(0, lines.length - height - state.scrollOffset)
        const currentEnd = currentStart + height - 1
        if (range.start < currentStart || range.start > currentEnd) {
          const margin = Math.min(3, Math.floor(height / 4))
          const targetStart = range.start < currentStart
            ? Math.max(0, range.start - margin)
            : Math.max(0, Math.min(range.start - (height - 1 - margin), maxOffset))
          state.scrollOffset = Math.max(0, Math.min(maxOffset, lines.length - height - targetStart))
        } else if (state.focusedToolId && state.expandedTools.has(state.focusedToolId)) {
          const desiredEnd = Math.min(range.end, range.start + height - 1)
          if (desiredEnd > currentEnd) {
            const targetStart = Math.max(0, Math.min(desiredEnd - height + 1, range.start))
            state.scrollOffset = Math.max(0, Math.min(maxOffset, lines.length - height - targetStart))
          }
        }
      }
    }

    return Math.max(0, lines.length - height - state.scrollOffset)
  }

  private contentLayout(state: TuiState): {
    lines: string[]
    focusLines: Map<string, { start: number; end: number }>
  } {
    const columns = this.columns()
    const expandedTools = [...state.expandedTools].sort().join("\0")
    const approvalDecisions = [...state.approvalDecisions]
      .map(([id, outcome]) => id + ":" + outcome)
      .join("\0")
    const startedToolIds = [...state.startedToolIds].sort().join("\0")
    const queuedSteers = state.queuedSteers.join("\0")
    const cached = this.cachedContent
    if (cached
      && cached.history === state.history
      && cached.pendingUserText === state.pendingUserText
      && cached.pendingText === state.pendingText
      && cached.pendingReasoning === state.pendingReasoning
      && cached.running === state.running
      && cached.reason === state.reason
      && cached.notice === state.notice
      && cached.compactingNotice === state.compactingNotice
      && cached.queuedSteers === queuedSteers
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
      return { lines: cached.lines, focusLines: cached.focusLines }
    }

    const { lines, focusLines } = this.buildContent(state)
    this.cachedContent = {
      history: state.history,
      pendingUserText: state.pendingUserText,
      pendingText: state.pendingText,
      pendingReasoning: state.pendingReasoning,
      running: state.running,
      reason: state.reason,
      notice: state.notice,
      compactingNotice: state.compactingNotice,
      queuedSteers,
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
      focusLines,
    }
    return { lines, focusLines }
  }

  private buildContent(state: TuiState): {
    lines: string[]
    focusLines: Map<string, { start: number; end: number }>
  } {
    const resultByCall = new Map<string, ToolResult>()
    for (const item of state.history) {
      if (item.kind === "message" && item.message.role === "tool") {
        resultByCall.set(item.message.toolCallId, item.message)
      }
    }
    const lines: string[] = []
    const focusLines = new Map<string, { start: number; end: number }>()
    for (let itemIndex = 0; itemIndex < state.history.length; itemIndex += 1) {
      const item = state.history[itemIndex]!
      if (item.kind === "compaction") {
        if (lines.length > 0) lines.push("")
        const start = lines.length
        lines.push(...this.renderCompactionBlock(item.id, item.summary, state))
        focusLines.set(item.id, { start, end: lines.length - 1 })
        continue
      }
      const message = item.message
      if (message.role === "user") {
        if (lines.length > 0) lines.push("")
        lines.push(...this.renderUserBlock(message.text))
      } else if (message.role === "assistant") {
        const hasReasoning = Boolean(message.reasoning?.trim())
        const hasText = Boolean(message.text?.trim())
        const hasTools = Boolean(message.toolCalls?.length)
        const hasUsage = Boolean(message.usage)
        if (!hasReasoning && !hasText && !hasTools && !hasUsage) continue
        if (hasReasoning && message.reasoning) {
          const start = lines.length
          const toggleId = thinkingToggleId(itemIndex)
          const expanded = state.expandedTools.has(toggleId)
          const focused = state.focusedToolId === toggleId
          const trimmed = message.reasoning.trim()
          const label = `${expanded ? "v" : ">"} thinking (${trimmed.length} chars)`
          if (focused) {
            const width = this.columns()
            const padding = Math.max(0, width - displayWidth(label))
            lines.push(this.theme.selected(this.theme.muted(label) + " ".repeat(padding)))
          } else {
            lines.push(this.theme.muted(label))
          }
          if (expanded) {
            this.pushMutedIndented(lines, trimmed)
          }
          focusLines.set(toggleId, { start, end: lines.length - 1 })
        }
        if (hasText) {
          lines.push(...renderMarkdownLines(message.text, this.columns(), this.theme))
        }
        for (const call of message.toolCalls ?? []) {
          const start = lines.length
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
              lines,
              call,
              result,
              outcome,
              status,
              expanded,
              focused,
              state.subagentTraces.get(call.id),
              state.subagentLoading.has(call.id),
            )
            focusLines.set(call.id, { start, end: lines.length - 1 })
            continue
          }

          const toolLabel = "tool: " + call.name
          const markerPlain = "● " + toolLabel
          const maxDetailWidth = Math.max(
            0,
            this.columns() - displayWidth(markerPlain) - status.length - 5,
          )
          const headerDetail = buildToolHeaderDetail(call, result, maxDetailWidth)
          const toolLine = markerPlain
            + (headerDetail.plain ? " " + headerDetail.plain : "")
            + " [" + status + "]"
          const paintedDot = this.paintStatusDot(status)
          const paintedDetail = headerDetail.plain
            ? " " + this.paintToolHeaderDetail(headerDetail)
            : ""
          if (focused) {
            const width = this.columns()
            const padding = Math.max(0, width - displayWidth(toolLine))
            const selectedLine = paintedDot
              + " "
              + this.theme.tool(toolLabel)
              + paintedDetail
              + " "
              + this.theme.muted("[" + status + "]")
              + " ".repeat(padding)
            lines.push(this.theme.selected(selectedLine))
          } else {
            lines.push(
              paintedDot
              + " "
              + this.theme.tool(toolLabel)
              + paintedDetail
              + " "
              + this.theme.muted("[" + status + "]"),
            )
          }
          if (outcome && outcome !== "allowed-once") {
            const paint = outcome === "rejected" || outcome === "cancelled"
              ? this.theme.warning
              : this.theme.error
            lines.push(...this.wrapBlock("Approval " + outcome).map(paint))
          }
          const hasFileDiff =
            (call.name === "edit" || call.name === "write") &&
            result !== undefined &&
            !result.isError &&
            isUnifiedDiffResult(result.text)
          if (hasFileDiff && result) {
            lines.push(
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
            lines.push(...this.wrapBlock(call.arguments))
            if (result) {
              if (result.isError) {
                // 先折行再逐行着色，防止 ANSI 颜色跨行泄漏。
                lines.push(...this.wrapBlock(result.text).map(this.theme.error))
              } else {
                lines.push(...this.wrapBlock(result.text))
              }
            }
          }
          focusLines.set(call.id, { start, end: lines.length - 1 })
        }
        if (message.usage) {
          const values = [
            message.usage.inputTokens === undefined ? undefined : "input " + message.usage.inputTokens,
            message.usage.cachedInputTokens === undefined ? undefined : "cached " + message.usage.cachedInputTokens,
            message.usage.outputTokens === undefined ? undefined : "output " + message.usage.outputTokens,
            message.usage.totalTokens === undefined ? undefined : "total " + message.usage.totalTokens,
          ].filter((value): value is string => value !== undefined)
          if (values.length) lines.push(this.theme.muted("(Tokens: " + values.join(", ") + ")"))
        }
      }
    }
    if (state.pendingUserText) {
      if (lines.length > 0) lines.push("")
      lines.push(...this.renderUserBlock(state.pendingUserText))
    }
    const hasPendingReasoning = Boolean(state.pendingReasoning.trim())
    const hasPendingText = Boolean(state.pendingText.trim())
    if (hasPendingReasoning || hasPendingText) {
      if (hasPendingReasoning) {
        lines.push(this.theme.muted(`thinking... (${state.pendingReasoning.trim().length} chars)`))
        this.pushMutedIndented(lines, state.pendingReasoning.trim(), LIVE_THINKING_TAIL_LINES)
      }
      if (hasPendingText) {
        lines.push(...renderMarkdownLines(state.pendingText, this.columns(), this.theme))
      }
    }
    if (state.queuedSteers.length > 0) {
      for (const steerText of state.queuedSteers) {
        const preview = steerText.replace(/\s+/g, " ").trim()
        lines.push(
          ...this.wrapBlock(`↳ Queued steer (next step): ${preview}`).map(this.theme.borderAccent),
        )
      }
    }
    if (state.compactingNotice) {
      lines.push(this.theme.borderAccent(`● ${state.compactingNotice}`))
    }
    if (!state.running) {
      if (state.notice) lines.push(...this.wrapBlock(state.notice).map(this.theme.warning))
      if (state.reason?.kind === "error") lines.push(this.theme.error("error: " + state.reason.error))
      if (state.reason?.kind === "aborted" || state.reason?.kind === "blocked") {
        lines.push(this.theme.warning(state.reason.kind + ": " + state.reason.reason))
      }
      if (state.reason?.kind === "max-tokens") lines.push(this.theme.warning("Stopped: output token limit reached."))
    }
    if (state.approval) {
      const origin = state.approval.subagentName ? `[${state.approval.subagentName}] ` : ""
      const queueHint = state.approvalQueueSize > 1 ? ` (1/${state.approvalQueueSize})` : ""
      lines.push(
        this.theme.warning(`Approval required${queueHint}: ${origin}${state.approval.toolName}`),
        ...this.wrapBlock(state.approval.reason).map(this.theme.muted),
      )
      if (state.approval.previewDiff) {
        const approvalExpanded = state.expandedTools.has(state.approval.callId)
        lines.push(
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
        lines.push(...this.wrapBlock(state.approval.arguments.slice(0, 400)))
      }
      const suggested = suggestAllowRule(state.approval.toolName, state.approval.arguments)
      if (suggested) {
        lines.push(this.theme.muted(`Always allow rule (A + Enter): ${suggested}`))
      }
    }
    return { lines, focusLines }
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
    const subagentMode = trace?.mode ?? parsed.mode
    const subagentName = trace?.name ?? parsed.name ?? (subagentMode === "explore" ? "Explorer" : "Subagent")
    const summaryLabel = formatSubagentStatus(status, trace)
    const effectiveStatus = trace?.status ?? status
    const subagentLabel = subagentMode === "explore"
      ? `subagent [explore]: ${subagentName}`
      : `subagent: ${subagentName}`
    const toolLine = "● " + subagentLabel + " [" + summaryLabel + "]"
    const paintedDot = this.paintStatusDot(effectiveStatus)

    if (focused) {
      const width = this.columns()
      const padding = Math.max(0, width - displayWidth(toolLine))
      const selectedLine = paintedDot
        + " "
        + this.theme.tool(subagentLabel)
        + " "
        + this.theme.muted("[" + summaryLabel + "]")
        + " ".repeat(padding)
      target.push(this.theme.selected(selectedLine))
    } else {
      target.push(
        paintedDot
        + " "
        + this.theme.tool(subagentLabel)
        + " "
        + this.theme.muted("[" + summaryLabel + "]"),
      )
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
        const subIndent = "  "
        const subWidth = Math.max(8, this.columns() - displayWidth("  │ " + subIndent))
        const subPrefix = this.theme.muted("  │ ") + subIndent
        for (const mdLine of renderMarkdownLines(msg.text, subWidth, this.theme)) {
          target.push(subPrefix + mdLine)
        }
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
                subResult.isError ? this.theme.error : undefined,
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
      const subIndent = "  "
      const subWidth = Math.max(8, this.columns() - displayWidth("  │ " + subIndent))
      const subPrefix = this.theme.muted("  │ ") + subIndent
      for (const mdLine of renderMarkdownLines(trace.pendingText, subWidth, this.theme)) {
        target.push(subPrefix + mdLine)
      }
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

  private paintStatusDot(status: string): string {
    if (status === "done" || status === "completed") {
      return this.theme.dotSuccess("●")
    }
    if (status === "running" || status === "pending") {
      return this.theme.dotRunning("●")
    }
    return this.theme.dotError("●")
  }

  private renderCompactionBlock(
    toggleId: string,
    summary: string,
    state: TuiState,
  ): string[] {
    const width = Math.max(1, this.columns())
    const expanded = state.expandedTools.has(toggleId)
    const focused = state.focusedToolId === toggleId
    const chevron = expanded ? "v" : ">"
    const hint = expanded ? " (Ctrl+E to collapse)" : " (Ctrl+E to expand)"
    const title = `● ${chevron} Context compacted`

    let headerLine: string
    const fullPlain = `── ${title}${hint} `
    const shortPlain = `── ${title} `
    if (displayWidth(fullPlain) + 2 <= width) {
      const rightRule = "─".repeat(Math.max(0, width - displayWidth(fullPlain)))
      headerLine =
        this.theme.border("── ")
        + this.theme.borderAccent(title)
        + this.theme.subtle(hint)
        + " "
        + this.theme.border(rightRule)
    } else if (displayWidth(shortPlain) <= width) {
      const rightRule = "─".repeat(Math.max(0, width - displayWidth(shortPlain)))
      headerLine =
        this.theme.border("── ")
        + this.theme.borderAccent(title)
        + " "
        + this.theme.border(rightRule)
    } else {
      const fitted = fitDisplayWidth(title, width).trimEnd()
      const pad = " ".repeat(Math.max(0, width - displayWidth(fitted)))
      headerLine = this.theme.borderAccent(fitted) + pad
    }

    const lines = [focused ? this.theme.selected(headerLine) : headerLine]
    if (!expanded) return lines

    const bodyWidth = Math.max(1, width - 2)
    const bodyLines = summary.length > 0
      ? renderMarkdownLines(summary, bodyWidth, this.theme)
      : [this.theme.muted("(empty summary)")]
    for (const line of bodyLines) {
      lines.push(this.theme.border("│ ") + line)
    }
    lines.push(this.theme.border("─".repeat(width)))
    return lines
  }

  private renderUserBlock(text: string): string[] {
    const columns = Math.max(4, this.columns())
    const prefixFirst = "> "
    const prefixCont = "  "
    const contentWidth = Math.max(1, columns - displayWidth(prefixFirst))
    const wrapped = text.split(/\r?\n/).flatMap((line) => wrapLine(line, contentWidth))
    const lines = wrapped.length > 0 ? wrapped : [""]
    return lines.map((line, index) =>
      this.theme.userLine(index === 0 ? prefixFirst : prefixCont, line),
    )
  }

  private renderBoxedInputRows(
    rawInputLines: readonly string[],
    state: TuiState,
    columns: number,
  ): string[] {
    const innerWidth = Math.max(0, columns - 4)
    const leftEdge = this.theme.border("│ ")
    const rightEdge = this.theme.border(" │")

    if (!state.input && rawInputLines.length === 1) {
      const promptStr = "❯ "
      const rawPlaceholder = state.running
        ? "Type to steer next step (Enter to queue)..."
        : "Ask anything, or type / for commands"
      const hintText = fitDisplayWidth(
        rawPlaceholder,
        Math.max(0, innerWidth - displayWidth(promptStr)),
      ).trimEnd()
      const used = displayWidth(promptStr) + displayWidth(hintText)
      const pad = " ".repeat(Math.max(0, innerWidth - used))
      const glyph = this.theme.promptGlyph(promptStr)
      return [
        leftEdge + glyph + (hintText ? this.theme.placeholder(hintText) : "") + pad + rightEdge,
      ]
    }

    return rawInputLines.map((line) => {
      const hasPrompt = line.startsWith("❯ ")
      const prefix = line.slice(0, 2)
      const body = line.slice(2)
      const used = displayWidth(line)
      const pad = " ".repeat(Math.max(0, innerWidth - used))
      const styledPrefix = hasPrompt ? this.theme.promptGlyph(prefix) : prefix
      return leftEdge + styledPrefix + this.theme.inputText(body) + pad + rightEdge
    })
  }

  private paintToolHeaderDetail(detail: ToolHeaderDetail): string {
    if (!detail.stats) {
      return this.theme.muted(detail.plain)
    }
    const pathPart = detail.path ? this.theme.muted(detail.path) + " " : ""
    const statsPart = this.theme.muted("(")
      + this.theme.dotSuccess(`+${detail.stats.added}`)
      + " "
      + this.theme.dotError(`-${detail.stats.removed}`)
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

function parseDelegateArgs(raw: string): { name?: string; prompt?: string; mode?: "explore" | "worker" } {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    return {
      name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : undefined,
      prompt: typeof obj.prompt === "string" && obj.prompt.trim() ? obj.prompt.trim() : undefined,
      mode: obj.mode === "explore" || obj.mode === "worker" ? obj.mode : undefined,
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

function buildComposerTopBorder(
  columns: number,
  theme: TuiTheme,
  leftBadge: { text: string; paint: (s: string) => string } | undefined,
  hints: ReadonlyArray<[string, string]>,
  paintBorder: (s: string) => string,
): string {
  const innerTarget = Math.max(0, columns - 2)
  if (innerTarget === 0) return paintBorder("╭╮")

  const leftPlain = leftBadge ? `─ ${leftBadge.text} ` : ""
  if (displayWidth(leftPlain) >= innerTarget) {
    return paintBorder("╭" + "─".repeat(innerTarget) + "╮")
  }

  let chosenHints: ReadonlyArray<[string, string]> = []
  for (let count = hints.length; count >= 1; count -= 1) {
    const candidate = hints.slice(0, count)
    const plainCandidate =
      " " + candidate.map(([k, desc]) => `${k} ${desc}`).join(" · ") + " ─"
    if (displayWidth(leftPlain) + displayWidth(plainCandidate) + 2 <= innerTarget) {
      chosenHints = candidate
      break
    }
  }

  const rightPlain = chosenHints.length > 0
    ? " " + chosenHints.map(([k, desc]) => `${k} ${desc}`).join(" · ") + " ─"
    : ""
  const fillCount = Math.max(
    0,
    innerTarget - displayWidth(leftPlain) - displayWidth(rightPlain),
  )

  let out = paintBorder("╭")
  if (leftBadge) {
    out += paintBorder("─ ") + leftBadge.paint(leftBadge.text) + " "
  }
  out += paintBorder("─".repeat(fillCount))
  if (chosenHints.length > 0) {
    out += " "
    chosenHints.forEach(([k, desc], idx) => {
      if (idx > 0) out += paintBorder(" · ")
      out += theme.keycap(k) + " " + theme.subtle(desc)
    })
    out += paintBorder(" ─")
  }
  out += paintBorder("╮")
  return out
}

/** 渲染底部单行上下文进度条：模型 · 思考强度   ━━━━────── 38% (24.8k/65.5k · cache 82%) */
export function formatContextStatusBar(
  usage: ContextUsageSnapshot,
  columns: number,
  theme: TuiTheme,
): string {
  const barWidth = 10
  const clampedRatio = Math.max(0, Math.min(1, usage.ratio))
  const filled = Math.round(clampedRatio * barWidth)
  const filledPart = "━".repeat(filled)
  const emptyPart = "─".repeat(barWidth - filled)
  const pct = `${Math.min(999, Math.round(usage.ratio * 100))}%`
  const usedPrefix = usage.baselineKind === "estimated" ? "~" : ""
  const counts = `${usedPrefix}${formatTokenCount(usage.usedTokens)}/${formatTokenCount(usage.contextWindow)}`
  const cachePart = usage.cacheHitRatio !== undefined
    ? ` · cache ${Math.round(usage.cacheHitRatio * 100)}%`
    : ""
  const detailText = `(${counts}${cachePart})`
  const barPlain = `${filledPart}${emptyPart} ${pct}`

  const paintPressure = usage.ratio >= 0.8
    ? theme.pressureHigh
    : usage.ratio >= 0.6
      ? theme.pressureWarn
      : theme.pressureLow
  const barPainted = `${paintPressure(filledPart)}${theme.trackEmpty(emptyPart)} ${paintPressure(pct)}`

  const modelLabel = usage.model && usage.model !== "(not selected)"
    ? usage.model
    : usage.provider
  const metaParts = [modelLabel, usage.effort, usage.approvalMode, usage.sandboxLabel]
    .filter((part): part is string => Boolean(part))
  const leftRaw = " " + metaParts.join(" · ")
  const rightRaw = `${barPlain} ${detailText} `

  const rightWidth = displayWidth(rightRaw)
  if (columns <= rightWidth) {
    return paintPressure(fitDisplayWidth(barPlain, columns).trimEnd())
  }

  const maxLeftWidth = columns - rightWidth - 2
  if (maxLeftWidth <= 0) {
    return `${barPainted} ${theme.subtle(detailText)}`
  }

  if (displayWidth(leftRaw) > maxLeftWidth) {
    const trimmed = fitDisplayWidth(leftRaw, maxLeftWidth).trimEnd()
    const pad = " ".repeat(Math.max(1, columns - displayWidth(trimmed) - rightWidth))
    return `${theme.subtle(trimmed)}${pad}${barPainted} ${theme.subtle(detailText)} `
  }

  const pad = " ".repeat(Math.max(1, columns - displayWidth(leftRaw) - rightWidth))
  const styledLeft =
    " "
    + metaParts
      .map((part, idx) => {
        if (idx === 0) return theme.keycap(part)
        if (part === "auto") return theme.tool(part)
        return theme.subtle(part)
      })
      .join(theme.border(" · "))
  return `${styledLeft}${pad}${barPainted} ${theme.subtle(detailText)} `
}
