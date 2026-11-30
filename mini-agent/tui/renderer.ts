import type { TuiState } from "./state.js"
import { displayWidth, fitDisplayWidth, wrapLine, writeFrame } from "./terminal.js"
import type { TuiTheme } from "./theme.js"
import type { Message } from "../types.js"

/** 根据状态绘制内容区和固定底部操作栏。 */
export class TuiRenderer {
  private cachedContent?: {
    messages: readonly Message[]
    pendingUserText: string
    pendingText: string
    running: boolean
    reason: TuiState["reason"]
    notice: string | undefined
    approval: TuiState["approval"]
    approvalQueueSize: number
    approvalInput: string
    approvalDecisions: string
    startedToolIds: string
    focusedToolId: string | undefined
    expandedTools: string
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
    let footer: string[]
    let inputRowOffset: number

    if (state.approval) {
      footer = [
        this.theme.warning("Ctrl+E expand  Y + Enter allow once  N + Enter reject  Esc / Ctrl+C cancel"),
        separator,
        "> " + state.approvalInput,
        separator,
      ]
      inputRowOffset = 3
    } else if (slashMatches.length > 0) {
      const selectedIdx = Math.max(0, Math.min(state.slashMenuIndex, slashMatches.length - 1))
      state.slashMenuIndex = selectedIdx
      const maxMenuItems = Math.max(1, Math.min(8, totalRows - 6))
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
        "> " + state.input,
        separator,
        ...menuLines,
      ]
      inputRowOffset = 2
    } else {
      footer = [
        this.theme.muted("Tab tools  Ctrl+E expand  Enter submit  Up/Down scroll  Ctrl+C cancel  Esc sessions  /help commands"),
        separator,
        "> " + state.input,
        separator,
      ]
      inputRowOffset = 3
    }

    const height = Math.max(1, totalRows - footer.length)
    const maxOffset = Math.max(0, lines.length - height)
    state.scrollOffset = Math.min(state.scrollOffset, maxOffset)
    const start = Math.max(0, lines.length - height - state.scrollOffset)
    const visible = lines.slice(start, start + height)
    while (visible.length < height) visible.push("")

    const row = Math.max(1, height + inputRowOffset)
    const column = Math.min(
      columns,
      3 + displayWidth(state.input.slice(0, state.cursor)),
    )
    const cursorControl = state.approval
      ? `\x1b[${row};${Math.min(columns, 3 + displayWidth(state.approvalInput))}H\x1b[?25h`
      : `\x1b[${row};${column}H\x1b[?25h`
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
      && cached.running === state.running
      && cached.reason === state.reason
      && cached.notice === state.notice
      && cached.approval === state.approval
      && cached.approvalQueueSize === state.approvalQueueSize
      && cached.approvalInput === state.approvalInput
      && cached.approvalDecisions === approvalDecisions
      && cached.startedToolIds === startedToolIds
      && cached.focusedToolId === state.focusedToolId
      && cached.expandedTools === expandedTools
      && cached.columns === columns) {
      return cached.lines
    }

    const lines = this.contentBlocks(state).flat()
    this.cachedContent = {
      messages: state.messages,
      pendingUserText: state.pendingUserText,
      pendingText: state.pendingText,
      running: state.running,
      reason: state.reason,
      notice: state.notice,
      approval: state.approval,
      approvalQueueSize: state.approvalQueueSize,
      approvalInput: state.approvalInput,
      approvalDecisions,
      startedToolIds,
      focusedToolId: state.focusedToolId,
      expandedTools,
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
    for (const message of state.messages) {
      if (message.role === "user") {
        blocks.push([
          this.theme.warning("user:"),
          ...this.wrapBlock(message.text),
        ])
        assistantBlock = undefined
        assistantStarted = false
      } else if (message.role === "assistant") {
        const hasText = Boolean(message.text?.trim())
        const hasTools = Boolean(message.toolCalls?.length)
        const hasUsage = Boolean(message.usage)
        if (!assistantStarted && (hasText || hasTools || hasUsage)) {
          assistantBlock = []
          blocks.push(assistantBlock)
          if (hasText || hasTools) assistantBlock.push(this.theme.assistant("assistant:"))
        }
        if (hasText || hasTools || hasUsage) {
          assistantStarted = true
        }
        if (!assistantBlock) continue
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
          const marker = (expanded ? "v" : ">") + " tool: " + call.name
          const toolLine = marker + " [" + status + "]"
          if (focused) {
            const width = this.columns()
            const padding = Math.max(0, width - displayWidth(toolLine))
            const selectedLine = this.theme.tool(marker)
              + " "
              + this.theme.muted("[" + status + "]")
              + " ".repeat(padding)
            assistantBlock.push(this.theme.selected(selectedLine))
          } else {
            assistantBlock.push(this.theme.tool(marker) + " " + this.theme.muted("[" + status + "]"))
          }
          if (outcome && outcome !== "allowed-once") {
            const paint = outcome === "rejected" || outcome === "cancelled"
              ? this.theme.warning
              : this.theme.error
            assistantBlock.push(...this.wrapBlock("Approval " + outcome).map(paint))
          }
          if (expanded) {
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
    if (state.pendingText.trim()) {
      if (!assistantStarted) {
        assistantBlock = [this.theme.assistant("assistant:")]
        blocks.push(assistantBlock)
      }
      assistantBlock?.push(...this.wrapBlock(state.pendingText))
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
      if (state.approval.arguments) {
        approvalBlock.push(...this.wrapBlock(state.approval.arguments.slice(0, 400)))
      }
      blocks.push(approvalBlock)
    }
    return blocks
  }

  private wrapBlock(text: string): string[] {
    const width = Math.max(1, this.columns())
    return text.split(/\r?\n/).flatMap((line) => wrapLine(line, width))
  }
}

function SLASH_NAME_WIDTHS(commands: ReadonlyArray<{ name: string }>): number[] {
  return commands.map((cmd) => cmd.name.length)
}
