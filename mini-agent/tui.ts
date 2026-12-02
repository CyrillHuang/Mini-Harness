import { emitKeypressEvents } from "node:readline"
import { homedir } from "node:os"
import { stdin as input, stdout as output } from "node:process"
import { Service, type Context } from "@deepseek-ai/cordis"
import type { SessionStartMode } from "./cli.js"
import { isReasoningEffort, isSupportedProvider } from "./llm/providers.js"
import { syncSystemPromptSections } from "./prompt/system-prompt.js"
import { agentStateDir } from "./session/storage-path.js"
import { createTokenMeter } from "./session/token-meter.js"
import { SLASH_COMMANDS, findSlashCommand, parseSlashCommand } from "./tui/commands.js"
import { ProviderPicker } from "./tui/provider-picker.js"
import { ResumePicker } from "./tui/resume-picker.js"
import { formatTokenCount, TuiRenderer } from "./tui/renderer.js"
import { TuiState } from "./tui/state.js"
import {
  CsiReassembler,
  isMouseSequence,
  isNewlineKey,
  normalizeKeypress,
  type KeypressInfo,
} from "./tui/terminal.js"
import { createTuiTheme } from "./tui/theme.js"
import { SessionPicker } from "./tui/session-picker.js"
import { WorkspacePicker } from "./tui/workspace-picker.js"
import type { SubagentStopReason } from "./subagents/types.js"
import type { ApprovalOutcome, ApprovalRequest } from "./tools/permission.js"
import {
  addPermissionRule,
  isApprovalMode,
  loadApprovalMode,
  loadPermissionRules,
  loadSandboxConfig,
  removePermissionRule,
  saveApprovalMode,
  saveSandboxMode,
  saveSandboxNetwork,
  settingsFilePath,
  suggestAllowRule,
  type ApprovalMode,
} from "./tools/permission-rules.js"
import { isSandboxMode, probeSandbox } from "./tools/sandbox.js"
import type { ToolCall, ToolResult } from "./types.js"

declare module "@deepseek-ai/cordis" {
  interface Context {
    tui: TuiPlugin
  }
}

export type TuiStartOptions = Readonly<{
  cwd?: string
  sessionMode?: SessionStartMode
  sessionId?: string
  preserveModelOverride?: boolean
  approvalModeOverride?: ApprovalMode
}>

type PendingApprovalItem = {
  request: ApprovalRequest
  resolve: (outcome: ApprovalOutcome) => void
}

/** 负责终端输入、Agent 调用和结果展示。 */
export class TuiPlugin extends Service {
  static inject = ["agent", "workspaceRegistry", "sessions", "jobs", "llm", "providers", "prompt"]

  private running?: Promise<void>
  private interactive = false
  private approvalModeOverride?: ApprovalMode
  private compactAbort?: AbortController
  private runOverlay?: <T>(fn: (signal: AbortSignal) => Promise<T>) => Promise<T>
  private readonly approvalQueue: PendingApprovalItem[] = []
  private readonly state = new TuiState()
  private readonly theme = createTuiTheme(Boolean(output.isTTY) && process.env.NO_COLOR === undefined)
  private readonly renderer = new TuiRenderer(
    (text) => { output.write(text) },
    this.theme,
    () => Math.max(6, output.rows || 24),
    () => Math.max(20, output.columns || 80),
  )
  private readonly workspacePicker = new WorkspacePicker(
    (text) => { output.write(text) },
    this.theme,
    () => Math.max(12, output.rows || 24),
    () => Math.max(20, output.columns || 80),
  )
  private readonly sessionPicker = new SessionPicker(
    (text) => { output.write(text) },
    this.theme,
    () => Math.max(12, output.rows || 24),
    () => Math.max(20, output.columns || 80),
  )
  private readonly providerPicker = new ProviderPicker(
    (text) => { output.write(text) },
    this.theme,
    () => Math.max(12, output.rows || 24),
    () => Math.max(20, output.columns || 80),
  )
  private readonly resumePicker = new ResumePicker(
    (text) => { output.write(text) },
    this.theme,
    () => Math.max(12, output.rows || 24),
    () => Math.max(20, output.columns || 80),
  )

  constructor(ctx: Context) {
    super(ctx, "tui")
    ctx.effect(() => {
      const disposers = [
        ctx.on("agent/turn-start", () => {
          if (!this.interactive) return
          this.syncState()
          this.state.beginTurn()
          this.renderer.render(this.state)
        }),
        ctx.on("agent/turn-end", ({ reason }) => {
          if (!this.interactive) return
          this.state.setCompacting(undefined)
          const remainingSteers = this.state.drainQueuedSteers()
          if (reason.kind === "aborted" && remainingSteers.length > 0 && !this.state.input.trim()) {
            this.state.setInput(remainingSteers.join("\n"))
          }
          this.syncState()
          this.state.focusedToolId = this.state.latestToolOrExpandableId()
          this.state.finish(reason)
          this.renderer.render(this.state)
        }),
        ctx.on("agent/steer-applied", ({ texts }) => {
          if (!this.interactive) return
          this.state.consumeSteers(texts)
          this.syncState()
          this.renderer.render(this.state)
        }),
        ctx.on("agent/compaction-start", ({ trigger }) => {
          if (!this.interactive) return
          const label = trigger === "manual"
            ? "Compacting context..."
            : trigger === "context-overflow"
              ? "Context overflow — auto-compacting..."
              : "Auto-compacting context..."
          this.state.setCompacting(label)
          this.renderer.render(this.state)
        }),
        ctx.on("agent/compaction-end", ({ trigger, beforeTokens, afterTokens, error }) => {
          if (!this.interactive) return
          this.state.setCompacting(undefined)
          this.syncState()
          if (trigger !== "manual" && !error && afterTokens !== undefined) {
            this.state.setNotice(
              `Auto-compacted context (${formatTokenCount(beforeTokens)} -> ~${formatTokenCount(afterTokens)} tokens).`,
            )
          }
          this.renderer.render(this.state)
        }),
        ctx.on("agent/assistant-delta", (delta) => {
          if (!this.state.running) return
          this.syncState()
          this.state.append(delta)
          this.renderer.render(this.state)
        }),
        ctx.on("agent/assistant-attempt-discard", () => {
          if (!this.state.running) return
          this.state.discardPendingText()
          this.renderer.render(this.state)
        }),
        ctx.on("tool/call", (execution) => {
          if (!this.state.running) return
          const messages = this.currentMessages()
          if (!messages.some((message) => message.role === "assistant"
            && message.toolCalls?.some((tool) => tool.id === execution.id))) return
          this.syncState()
          this.state.focusedToolId = execution.id
          this.renderer.render(this.state)
        }),
        ctx.on("tools/result", (call, result) => {
          if (!this.state.running) return
          const messages = this.currentMessages()
          if (!messages.some((message) => message.role === "assistant"
            && message.toolCalls?.some((tool) => tool.id === call.id))) return
          // 此事件早于 tool/result 入账，先展示已返回的工具结果。
          this.syncState({
            role: "tool",
            toolCallId: call.id,
            text: result.text,
            isError: result.isError,
          })
          this.renderer.render(this.state)
        }),
        ctx.on("approval/request", (request, next) =>
          this.handleApprovalRequest(request, next)),
        ctx.on("approval/cancelled", (request) => {
          const idx = this.approvalQueue.findIndex((item) => item.request.callId === request.callId)
          if (idx < 0) return
          const [removed] = this.approvalQueue.splice(idx, 1)
          removed?.resolve("cancelled")
          this.syncActiveApproval()
          if (this.interactive) this.renderer.render(this.state)
        }),
        ctx.on("approval/decided", (request, outcome) => {
          if (!this.interactive) return
          this.state.recordApproval(request.callId, outcome)
          this.renderer.render(this.state)
        }),
        ctx.on("subagent/update", (snapshot) => {
          if (!this.interactive || !snapshot.toolCallId) return
          const current = this.ctx.sessions.currentOrUndefined()
          if (!current || current.sessionId !== snapshot.parentSessionId) return
          this.state.setSubagentTrace(snapshot.toolCallId, snapshot)
          this.renderer.render(this.state)
        }),
      ]
      return () => {
        this.cancelAllApprovals("unavailable")
        for (const dispose of disposers) dispose()
      }
    }, "tui event handlers")
  }

  /** 启动交互循环；重复调用会等待同一个循环。 */
  start(options: TuiStartOptions = {}): Promise<void> {
    this.ctx.fiber.assertActive()
    this.approvalModeOverride = options.approvalModeOverride
    this.running ??= this.runLoop(options).finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async runLoop(options: TuiStartOptions): Promise<void> {
    const stop = new AbortController()
    const alternateScreen = Boolean(output.isTTY)
    const onSignal = () => {
      this.ctx.agent.cancel("signal received")
      stop.abort()
    }
    process.once("SIGTERM", onSignal)
    process.once("SIGINT", onSignal)

    // 清理上一次异常退出可能遗留的鼠标报告模式。
    if (output.isTTY) output.write("\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l")
    if (alternateScreen) output.write("\x1b[?1049h\x1b[2J\x1b[H")
    this.ctx.effect(
      () => () => {
        stop.abort()
      },
      "tui input",
    )

    let pendingDirectStart: {
      cwd: string
      sessionMode: SessionStartMode
      sessionId?: string
    } | undefined = {
      cwd: options.cwd ?? process.cwd(),
      sessionMode: options.sessionMode ?? "new",
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    }

    try {
      while (!stop.signal.aborted) {
        let workspacePath: string | undefined
        let skipSessionPickerOnce = false
        let directSessionMode: SessionStartMode | undefined
        let directSessionId: string | undefined

        if (pendingDirectStart) {
          workspacePath = pendingDirectStart.cwd
          directSessionMode = pendingDirectStart.sessionMode
          directSessionId = pendingDirectStart.sessionId
          skipSessionPickerOnce = directSessionMode !== "resume" || directSessionId !== undefined
          pendingDirectStart = undefined
        } else {
          workspacePath = await this.workspacePicker.pick(homedir(), stop.signal)
        }
        if (workspacePath === undefined) return
        const workspace = this.ctx.workspaceRegistry.create(workspacePath)

        while (!stop.signal.aborted) {
          let isExistingSession = false
          let startupNotice: string | undefined

          if (skipSessionPickerOnce) {
            skipSessionPickerOnce = false
            if (directSessionMode === "resume" && directSessionId) {
              await this.ctx.sessions.restore(directSessionId)
              isExistingSession = true
            } else if (directSessionMode === "continue") {
              const summaries = await this.ctx.sessions.list(workspace.path)
              const latest = summaries[0]
              if (latest) {
                await this.ctx.sessions.restore(latest.id)
                isExistingSession = true
              } else {
                const session = this.ctx.sessions.create({
                  cwd: workspace.path,
                  name: process.env.MINI_AGENT_SESSION_NAME,
                })
                this.ctx.sessions.select(session.sessionId)
                startupNotice = "No previous session in this workspace; started a new session."
              }
            } else {
              const session = this.ctx.sessions.create({
                cwd: workspace.path,
                name: process.env.MINI_AGENT_SESSION_NAME,
              })
              this.ctx.sessions.select(session.sessionId)
            }
          } else {
            const summaries = await this.ctx.sessions.list(workspace.path)
            const choice = await this.sessionPicker.pick(workspace.path, summaries, stop.signal)
            if (!choice) break
            isExistingSession = choice.kind === "open" || choice.kind === "rename"
            if (choice.kind === "open") {
              await this.ctx.sessions.restore(choice.id)
            } else if (choice.kind === "rename") {
              await this.ctx.sessions.rename(choice.id, choice.name)
              await this.ctx.sessions.restore(choice.id)
            } else {
              const session = this.ctx.sessions.create({
                cwd: workspace.path,
                name: choice.name ?? process.env.MINI_AGENT_SESSION_NAME,
              })
              this.ctx.sessions.select(session.sessionId)
            }
          }

          this.syncSessionModel(isExistingSession && !options.preserveModelOverride)
          await syncSystemPromptSections(this.ctx)
          const recoveryNotice = this.ctx.agent.session.consumeRecoveryNotice()
          this.state.resetSession()
          this.state.setNotice(recoveryNotice ?? startupNotice)
          const action = await this.runInteractive(stop)
          if (action === "back") continue
          return
        }
      }
    } finally {
      process.off("SIGTERM", onSignal)
      process.off("SIGINT", onSignal)
      if (input.isTTY) input.setRawMode(false)
      input.pause()
      if (output.isTTY) output.write("\x1b[<u\x1b[?2004l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?25h")
      if (alternateScreen) output.write("\x1b[?1049l")
    }
  }

  private async runInteractive(stop: AbortController): Promise<"exit" | "back"> {
    if (!input.isTTY) throw new Error("TUI requires an interactive terminal")
    const interactionStop = new AbortController()
    const abortInteraction = () => interactionStop.abort()
    stop.signal.addEventListener("abort", abortInteraction, { once: true })
    let action: "exit" | "back" = "exit"
    emitKeypressEvents(input)
    input.setRawMode(true)
    input.resume()
    // 启用 Kitty 键盘协议（区分 Shift+Enter）与 Bracketed Paste（多行粘贴不误触发提交）。
    if (output.isTTY) output.write("\x1b[>1u\x1b[?2004h")
    this.interactive = true
    this.syncState()
    this.state.restoreApprovalDecisions(this.ctx.agent.session.approvalDecisions())
    this.renderer.render(this.state)

    const csiReassembler = new CsiReassembler()
    let inPaste = false
    let pasteBuffer = ""
    let pasteSawCr = false

    const onKeypress = (
      rawText: string | undefined,
      rawKey: KeypressInfo,
    ) => {
      const assembled = csiReassembler.feed(rawText, rawKey)
      if (!assembled) return

      // 处理 Bracketed Paste：\x1b[200~ ... \x1b[201~ 内的所有换行一律保留为多行文本，不触发提交。
      if (assembled.key.name === "paste-start" || assembled.key.sequence === "\x1b[200~") {
        inPaste = true
        pasteBuffer = ""
        pasteSawCr = false
        return
      }
      if (assembled.key.name === "paste-end" || assembled.key.sequence === "\x1b[201~") {
        inPaste = false
        const pasted = pasteBuffer
        pasteBuffer = ""
        pasteSawCr = false
        if (pasted && !this.compactAbort && this.approvalQueue.length === 0) {
          this.state.insert(pasted)
          this.renderer.render(this.state)
        }
        return
      }
      if (inPaste) {
        const seq = assembled.key.sequence ?? assembled.text ?? ""
        if (seq === "\r" || assembled.key.name === "return") {
          pasteBuffer += "\n"
          pasteSawCr = true
          return
        }
        if (seq === "\n" || assembled.key.name === "enter") {
          if (pasteSawCr) {
            pasteSawCr = false
            return
          }
          pasteBuffer += "\n"
          return
        }
        pasteSawCr = false
        if (seq === "\t" || assembled.key.name === "tab") {
          pasteBuffer += "  "
          return
        }
        const chunk = assembled.text ?? (seq.startsWith("\x1b") ? "" : seq)
        if (chunk) {
          pasteBuffer += chunk.replace(/\r\n?/g, "\n").replace(/\t/g, "  ")
        }
        return
      }

      if (isMouseSequence(assembled.text, assembled.key.sequence)) return
      const normalized = normalizeKeypress(assembled.text, assembled.key)
      if (!normalized) return
      const { text, key } = normalized
      if (key.ctrl && key.name === "c") {
        if (this.approvalQueue.length > 0) {
          this.resolveCurrentApproval("cancelled")
          if (this.state.running) this.ctx.agent.cancel("approval cancelled")
          return
        }
        if (this.compactAbort) {
          this.compactAbort.abort("user stopped")
          return
        }
        if (this.state.running) {
          this.ctx.agent.cancel("user stopped")
          return
        }
        // 空闲时按 Ctrl+C 直接退出。
        interactionStop.abort()
        return
      }
      if (this.approvalQueue.length > 0) {
        const currentApproval = this.approvalQueue[0]?.request
        const suggested = currentApproval
          ? suggestAllowRule(currentApproval.toolName, currentApproval.arguments)
          : undefined
        if (key.name === "escape") {
          this.resolveCurrentApproval("cancelled")
        } else if (key.name === "return" && !key.shift) {
          if (this.state.approvalInput === "y") {
            this.resolveCurrentApproval("allowed-once")
          } else if (this.state.approvalInput === "a" && suggested) {
            try {
              addPermissionRule("allow", suggested)
            } catch {
              // ignore persistence errors so approval flow never deadlocks
            }
            this.resolveCurrentApproval("allowed-once")
          } else if (this.state.approvalInput === "n") {
            this.resolveCurrentApproval("rejected")
          }
        } else if (key.ctrl && key.name === "e") {
          this.toggleApprovalTool()
        } else if (key.name === "backspace" || key.name === "delete") {
          this.state.clearApprovalInput()
          this.renderer.render(this.state)
        } else {
          const ch = text?.toLowerCase()
          if (ch === "y" || ch === "n" || (ch === "a" && suggested)) {
            this.state.setApprovalInput(ch)
            this.renderer.render(this.state)
          }
        }
        return
      }
      const slashMatches = this.state.activeSlashCommands()
      if (slashMatches.length > 0) {
        if (key.name === "up") {
          this.state.moveSlashSelection(-1)
          this.renderer.render(this.state)
          return
        }
        if (key.name === "down") {
          this.state.moveSlashSelection(1)
          this.renderer.render(this.state)
          return
        }
        if (key.name === "tab") {
          const picked = this.state.selectedSlashCommand()
          if (picked) {
            this.state.setInput(picked.takesArgs ? `${picked.name} ` : picked.name)
          }
          this.renderer.render(this.state)
          return
        }
        if (key.name === "escape") {
          this.state.clearInput()
          this.renderer.render(this.state)
          return
        }
        if (key.name === "return" && !isNewlineKey(key)) {
          const picked = this.state.selectedSlashCommand()
          if (picked) {
            // 如果用户只打了前缀（例如 /re）且命令需要参数，先补全成 "/rename " 方便直接输入参数；
            // 如果用户已经完整输入了 "/rename" 却没带参数并回车，进入执行逻辑展示用法提示。
            if (picked.takesArgs && this.state.input.trim().toLowerCase() !== picked.name) {
              this.state.setInput(`${picked.name} `)
              this.renderer.render(this.state)
              return
            }
            this.state.clearInput()
            if (this.state.scrollOffset > 0) this.state.scrollToBottom()
            if (picked.name === "/exit") {
              interactionStop.abort()
              return
            }
            void this.handleSlashCommand(picked.name)
            return
          }
        }
      }

      if (key.ctrl && key.name === "e") this.toggleFocusedTool()
      else if (key.name === "tab") this.moveToolFocus(key.shift ? -1 : 1)
      else if (key.name === "pageup") this.state.scrollOffset += 5
      else if (key.name === "pagedown") this.state.scrollOffset = Math.max(0, this.state.scrollOffset - 5)
      else if (key.name === "home") this.state.scrollToTop()
      else if (key.name === "end") this.state.scrollToBottom()
      else if (key.name === "up") this.state.scrollOffset += 1
      else if (key.name === "down") this.state.scrollOffset = Math.max(0, this.state.scrollOffset - 1)
      else if (key.name === "left") this.state.moveCursor(-1)
      else if (key.name === "right") this.state.moveCursor(1)
      else if (key.name === "backspace") this.state.backspace()
      else if (key.name === "delete") this.state.delete()
      else if (isNewlineKey(key)) {
        if (!this.compactAbort) this.state.insert("\n")
      } else if (key.name === "return") {
        if (this.state.running) {
          if (!this.compactAbort) {
            const candidate = this.state.input.trim()
            if (candidate.length > 0) {
              const isSlash = candidate === "/exit"
                || (candidate.startsWith("/") && Boolean(findSlashCommand(parseSlashCommand(candidate).name)))
              if (!isSlash) {
                const steerText = this.state.clearInput().trim()
                this.state.scrollToBottom()
                this.state.enqueueSteer(steerText)
                this.ctx.agent.steer(steerText)
              }
            } else if (this.state.scrollOffset > 0) {
              this.state.scrollToBottom()
            }
          }
        } else {
          if (this.state.scrollOffset > 0) this.state.scrollToBottom()
          const command = this.state.clearInput().trim()
          if (command === "/exit") interactionStop.abort()
          else if (command.startsWith("/")) void this.handleSlashCommand(command)
          else if (command) void this.submit(command)
        }
      } else if (key.name === "escape" && !this.state.running) {
        if (this.hasActiveJobs()) {
          this.state.setNotice("Cannot switch sessions while background jobs are running.")
        } else {
          action = "back"
          interactionStop.abort()
        }
      } else if (text && !key.ctrl && !key.meta) {
        this.state.insert(text)
      }
      this.renderer.render(this.state)
    }

    input.on("keypress", onKeypress)
    const onResize = () => this.renderer.render(this.state)
    output.on("resize", onResize)
    this.runOverlay = async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      input.off("keypress", onKeypress)
      output.off("resize", onResize)
      csiReassembler.reset()
      inPaste = false
      pasteBuffer = ""
      pasteSawCr = false
      if (output.isTTY) output.write("\x1b[<u\x1b[?2004l")
      try {
        return await fn(interactionStop.signal)
      } finally {
        if (!interactionStop.signal.aborted && input.isTTY) {
          input.setRawMode(true)
          input.resume()
          if (output.isTTY) output.write("\x1b[>1u\x1b[?2004h")
          input.on("keypress", onKeypress)
          output.on("resize", onResize)
          this.renderer.render(this.state)
        }
      }
    }
    try {
      await new Promise<void>((resolve) => {
        if (interactionStop.signal.aborted) resolve()
        else interactionStop.signal.addEventListener("abort", () => resolve(), { once: true })
      })
    } finally {
      this.runOverlay = undefined
      this.cancelAllApprovals("cancelled")
      this.interactive = false
      if (output.isTTY) output.write("\x1b[<u\x1b[?2004l")
      input.off("keypress", onKeypress)
      output.off("resize", onResize)
      stop.signal.removeEventListener("abort", abortInteraction)
    }
    return action
  }

  private hasActiveJobs(): boolean {
    return this.ctx.jobs.list().some((job) => job.status === "running" || job.status === "stopping")
  }

  private async handleApprovalRequest(
    request: ApprovalRequest,
    next: () => Promise<unknown>,
  ): Promise<unknown> {
    if (!this.interactive) return next()

    return new Promise<ApprovalOutcome>((resolve) => {
      this.approvalQueue.push({ request, resolve })
      this.syncActiveApproval()
      this.renderer.render(this.state)
    })
  }

  private syncActiveApproval(): void {
    const head = this.approvalQueue[0]
    this.state.setApproval(head?.request, this.approvalQueue.length)
  }

  private resolveCurrentApproval(outcome: ApprovalOutcome): void {
    const current = this.approvalQueue.shift()
    if (!current) return
    this.state.recordApproval(current.request.callId, outcome)
    this.syncActiveApproval()
    current.resolve(outcome)
    this.renderer.render(this.state)
  }

  private cancelAllApprovals(outcome: ApprovalOutcome): void {
    while (this.approvalQueue.length > 0) {
      const item = this.approvalQueue.shift()
      item?.resolve(outcome)
    }
    this.state.clearApproval()
  }

  private syncSessionModel(isExistingSession: boolean) {
    const session = this.ctx.agent.session
    const applied = isExistingSession
      ? this.ctx.providers.applySessionModel(session.modelConfig())
      : { restored: false, status: this.ctx.providers.restoreDefault() }
    this.ctx.agent.setProvider(applied.status.id)
    return applied
  }

  private async submit(userText: string): Promise<void> {
    this.state.setNotice(undefined)
    const active = this.ctx.providers.getProvider(this.ctx.providers.activeProvider)
    if (active.hasApiKey) {
      await this.ctx.agent.session.recordModel(active.id, active.model || undefined, active.effort)
    }
    this.state.begin(userText, this.ctx.agent.session.entries())
    this.renderer.render(this.state)
    try {
      await this.ctx.agent.run({ userText })
      this.syncState()
    } catch (error) {
      this.state.finish({ kind: "error", error: String(error) })
    }
    this.renderer.render(this.state)
  }

  private currentMessages() {
    return this.ctx.agent.session.messages()
  }

  private syncState(pendingToolResult?: ToolResult): void {
    const session = this.ctx.agent.session
    const entries = session.activeEntries()
    // Layer 3：会话区展示使用独立的 SessionHistory（保留被压缩的旧历史）。
    const history = pendingToolResult
      ? [...session.history(), { kind: "message" as const, message: pendingToolResult }]
      : session.history()
    this.state.syncHistory(history, entries)

    // Layer 2：上下文进度条严格对齐模型实际可见的 Session.messages()。
    const modelMessages = pendingToolResult
      ? [...session.messages(), pendingToolResult]
      : session.messages()
    this.refreshContextUsage(modelMessages)
  }

  private refreshContextUsage(messages?: ReturnType<TuiPlugin["currentMessages"]>): void {
    const usage = this.ctx.agent.contextUsage(messages)
    const sandbox = loadSandboxConfig()
    const sandboxLabel = sandbox.mode === "workspace-write"
      ? (sandbox.allowNetwork ? "sandbox:ws+net" : "sandbox:ws")
      : sandbox.mode === "read-only"
        ? (sandbox.allowNetwork ? "sandbox:ro+net" : "sandbox:ro")
        : "sandbox:off"
    this.state.setContextUsage({
      ...usage,
      effort: this.ctx.providers.effort,
      approvalMode: this.approvalModeOverride ?? loadApprovalMode(),
      sandboxLabel,
    })
  }

  private moveToolFocus(direction: 1 | -1): void {
    const ids = this.state.expandableIds()
    if (ids.length === 0) return
    const current = ids.indexOf(this.state.focusedToolId ?? "")
    const index = current < 0
      ? (direction > 0 ? 0 : ids.length - 1)
      : (current + direction + ids.length) % ids.length
    this.state.focusedToolId = ids[index]
    this.state.revealFocus = true
    this.renderer.render(this.state)
  }

  private toggleFocusedTool(): void {
    const ids = this.state.expandableIds()
    const targetId = (this.state.focusedToolId && ids.includes(this.state.focusedToolId))
      ? this.state.focusedToolId
      : ids.at(-1)
    if (!targetId) return
    this.state.focusedToolId = targetId
    this.state.toggleTool(targetId)
    this.state.revealFocus = true
    this.renderer.render(this.state)
    const call = this.toolCalls().find((item) => item.id === targetId)
    if (call) void this.loadSubagentTraceIfNeeded(call)
  }

  /** 审批中的 call 可能属于隔离的子 Agent；此时回退到外层 delegate。 */
  private toggleApprovalTool(): void {
    const approvalId = this.state.approval?.callId
    const calls = this.toolCalls()
    const call = calls.find((item) => item.id === approvalId)
      ?? calls.find((item) => item.id === this.state.focusedToolId)
      ?? calls.at(-1)
    if (!call) return
    this.state.focusedToolId = call.id
    this.state.toggleTool(call.id)
    this.renderer.render(this.state)
    void this.loadSubagentTraceIfNeeded(call)
  }

  /** 展开历史 delegate 时按需加载子 Session 轨迹（兼容无 toolCallId 的旧日志）。 */
  private async loadSubagentTraceIfNeeded(call: ToolCall): Promise<void> {
    if (call.name !== "delegate") return
    if (!this.state.expandedTools.has(call.id)) return
    if (this.state.subagentTraces.has(call.id) || this.state.subagentLoading.has(call.id)) return

    const parentSession = this.ctx.sessions.currentOrUndefined()
    if (!parentSession) return

    const childSessionId = this.resolveChildSessionId(call.id)
    if (!childSessionId) return

    const parentSessionId = parentSession.sessionId
    this.state.setSubagentLoading(call.id, true)
    this.renderer.render(this.state)

    try {
      const child = await this.ctx.sessions.openSubagent(parentSessionId, childSessionId)
      if (this.ctx.sessions.currentOrUndefined()?.sessionId !== parentSessionId) return
      const settled = parentSession.entries().find(
        (entry) => entry.type === "subagent/settled" && entry.data.childSessionId === childSessionId,
      )
      const status: "running" | SubagentStopReason = settled?.type === "subagent/settled"
        ? settled.data.stopReason
        : "completed"
      const startedToolIds = child.entries()
        .filter((entry) => entry.type === "tool/call")
        .map((entry) => entry.data.id)
      this.state.setSubagentTrace(call.id, Object.freeze({
        parentSessionId,
        childSessionId,
        toolCallId: call.id,
        name: child.sessionName,
        status,
        messages: child.messages(),
        pendingText: "",
        startedToolIds,
      }))
    } catch {
      this.state.setSubagentLoading(call.id, false)
    }
    if (this.interactive && this.ctx.sessions.currentOrUndefined()?.sessionId === parentSessionId) {
      this.renderer.render(this.state)
    }
  }

  private resolveChildSessionId(toolCallId: string): string | undefined {
    const parentSession = this.ctx.sessions.currentOrUndefined()
    if (!parentSession) return undefined
    for (const entry of parentSession.entries()) {
      if (entry.type === "subagent/catalog" && entry.data.toolCallId === toolCallId) {
        return entry.data.childSessionId
      }
    }
    const resultItem = this.state.history.find(
      (item) => item.kind === "message"
        && item.message.role === "tool"
        && item.message.toolCallId === toolCallId,
    )
    const resultMsg = resultItem?.kind === "message" ? resultItem.message : undefined
    if (resultMsg?.role === "tool") {
      try {
        const parsed = JSON.parse(resultMsg.text) as Record<string, unknown>
        if (typeof parsed.child_session_id === "string" && parsed.child_session_id) {
          return parsed.child_session_id
        }
      } catch {
        // ignore non-JSON tool result
      }
    }
    return undefined
  }

  private toolCalls() {
    return this.state.history.flatMap((item) =>
      item.kind === "message" && item.message.role === "assistant"
        ? item.message.toolCalls ?? []
        : [],
    )
  }

  private async handleSlashCommand(command: string): Promise<void> {
    const { name, arg } = parseSlashCommand(command)
    const spec = findSlashCommand(name)

    if (!spec) {
      this.state.setNotice(`Unknown command: ${name}. Type /help to list available commands.`)
      this.renderer.render(this.state)
      return
    }

    if (name === "/help") {
      const width = Math.max(...SLASH_COMMANDS.map((c) => c.usage.length)) + 2
      this.state.setNotice([
        "Available commands:",
        ...SLASH_COMMANDS.map((c) => `  ${c.usage.padEnd(width, " ")}${c.description}`),
      ].join("\n"))
      this.renderer.render(this.state)
      return
    }

    if (name === "/status") {
      const session = this.ctx.agent.session
      const provider = this.ctx.agent.options.provider
      let modelLabel = provider
      try {
        const info = this.ctx.llm.modelInfo(provider)
        modelLabel = `${info.provider} / ${info.model}  [effort: ${this.ctx.providers.effort}]${info.contextWindow ? ` (ctx ${info.contextWindow})` : ""}`
      } catch {
        // ignore missing adapter info
      }
      const jobs = this.ctx.jobs.list(session.sessionId)
      const activeJobs = jobs.filter((j) => j.status === "running" || j.status === "stopping").length
      const subagentCount = session.activeEntries().filter((e) => e.type === "subagent/catalog").length
      const logPath = session.filePath ?? "(in-memory)"
      const ctxUsage = this.ctx.agent.contextUsage()
      const ctxPrefix = ctxUsage.baselineKind === "estimated" ? "~" : ""
      const ctxPct = Math.round(ctxUsage.ratio * 100)
      const cacheInfo = ctxUsage.cacheHitRatio !== undefined
        ? `, cache ${Math.round(ctxUsage.cacheHitRatio * 100)}%`
        : ""
      const sandbox = loadSandboxConfig()
      const sandboxSummary = sandbox.mode === "off"
        ? "off"
        : `${sandbox.mode} (network: ${sandbox.allowNetwork ? "on" : "off"})`
      this.state.setNotice([
        `Session:    ${session.sessionName}`,
        `Session ID: ${session.sessionId}`,
        `Workspace:  ${session.cwd ?? "(none)"}`,
        `Log file:   ${logPath}`,
        `Model:      ${modelLabel}`,
        `Approval:   ${loadApprovalMode()}`,
        `Sandbox:    ${sandboxSummary}`,
        `Context:    ${ctxPrefix}${ctxUsage.usedTokens} / ${ctxUsage.contextWindow} tokens (${ctxPct}%${cacheInfo})`,
        `History:    ${session.history().length} history items / ${session.messages().length} model messages / ${session.entries().length} log entries`,
        `Activity:   ${activeJobs} active job(s), ${subagentCount} subagent run(s)`,
      ].join("\n"))
      this.renderer.render(this.state)
      return
    }

    if (name === "/prompt") {
      await syncSystemPromptSections(this.ctx)
      const { system, tools } = this.ctx.prompt.assemble()
      const meter = createTokenMeter()
      const promptTokens = meter.measure([], {
        provider: "",
        model: "",
        systemPrompt: system,
        toolsSchema: "",
      })
      const totalEnvelopeTokens = meter.measure([], {
        provider: "",
        model: "",
        systemPrompt: system,
        toolsSchema: JSON.stringify(tools),
      })
      const toolNames = tools.map((t) => t.function.name).join(", ") || "(none)"
      const stateDir = agentStateDir()
      this.state.setNotice([
        `System Prompt (~${promptTokens} tokens; with ${tools.length} tool schemas: ~${totalEnvelopeTokens} tokens)`,
        `Active tools: ${toolNames}`,
        `Custom files: ${stateDir}/SYSTEM.md (override) | ${stateDir}/APPEND_SYSTEM.md (append) | <workspace>/AGENTS.md`,
        "─".repeat(60),
        system || "(empty)",
      ].join("\n"))
      this.renderer.render(this.state)
      return
    }

    if (name === "/clear") {
      await this.handleClearCommand()
      return
    }

    if (name === "/compact") {
      await this.handleCompactCommand(arg)
      return
    }

    if (name === "/undo") {
      await this.handleUndoCommand()
      return
    }

    if (name === "/provider") {
      await this.handleProviderCommand(arg)
      return
    }

    if (name === "/resume") {
      await this.handleResumeCommand()
      return
    }

    if (name === "/model") {
      await this.handleModelCommand(arg)
      return
    }

    if (name === "/effort") {
      await this.handleEffortCommand(arg)
      return
    }

    if (name === "/mode") {
      await this.handleModeCommand(arg)
      return
    }

    if (name === "/sandbox") {
      await this.handleSandboxCommand(arg)
      return
    }

    if (name === "/permissions") {
      this.handlePermissionsCommand(arg)
      return
    }

    if (name === "/jobs") {
      const jobs = this.ctx.jobs.list(this.ctx.agent.session.sessionId)
      if (jobs.length === 0) {
        this.state.setNotice("No background jobs in this session.")
      } else {
        this.state.setNotice([
          "Background jobs:",
          ...jobs.map((job) => `  ${job.id}  [${job.status}]  ${job.label}`),
        ].join("\n"))
      }
      this.renderer.render(this.state)
      return
    }

    if (name === "/subagents") {
      const entries = this.ctx.agent.session.activeEntries()
      const settled = new Map<string, string>()
      for (const entry of entries) {
        if (entry.type === "subagent/settled") {
          settled.set(entry.data.childSessionId, entry.data.stopReason)
        }
      }
      const children = entries.filter((entry) => entry.type === "subagent/catalog")
      if (children.length === 0) {
        this.state.setNotice("No subagents delegated in this session.")
      } else {
        this.state.setNotice([
          "Delegated subagents:",
          ...children.map((entry) => {
            const status = settled.get(entry.data.childSessionId) ?? "running"
            return `  ${entry.data.name}  [${status}]  ${entry.data.childSessionId}`
          }),
        ].join("\n"))
      }
      this.renderer.render(this.state)
      return
    }

    if (name === "/collapse") {
      this.state.collapseTools()
      this.state.setNotice(undefined)
      this.renderer.render(this.state)
      return
    }

    if (name === "/rename") {
      if (!arg) {
        this.state.setNotice(`Usage: ${spec.usage}\nExample: /rename Refactor auth module`)
        this.renderer.render(this.state)
        return
      }
      try {
        await this.ctx.sessions.rename(this.ctx.agent.session.sessionId, arg)
        this.state.setNotice(`Session renamed to: ${arg}`)
      } catch (error) {
        this.state.setNotice(`Rename failed: ${String(error)}`)
      }
      this.renderer.render(this.state)
      return
    }

    if (name === "/expand") {
      if (!/^\d+$/.test(arg) || Number(arg) < 1) {
        this.state.setNotice(`Usage: ${spec.usage}\nExample: /expand 1`)
        this.renderer.render(this.state)
        return
      }
      const index = Number(arg) - 1
      const call = this.toolCalls()[index]
      if (!call) {
        this.state.setNotice(`Unknown tool number: ${arg}`)
      } else {
        this.state.toggleTool(call.id)
        this.state.setNotice(undefined)
        void this.loadSubagentTraceIfNeeded(call)
      }
      this.renderer.render(this.state)
      return
    }
  }

  private async handleProviderCommand(arg: string): Promise<void> {
    if (arg) {
      const target = arg.toLowerCase()
      if (!isSupportedProvider(target)) {
        this.state.setNotice(`Unsupported provider: ${arg}\nSupported providers: qwen, deepseek`)
        this.renderer.render(this.state)
        return
      }
      const info = this.ctx.providers.getProvider(target)
      if (!info.hasApiKey && this.runOverlay) {
        const picked = await this.runOverlay((signal) =>
          this.providerPicker.pickProvider(this.ctx.providers.listProviders(), signal, target),
        )
        if (!picked) return
        if (picked.kind === "set-key") {
          this.ctx.providers.setApiKey(picked.providerId, picked.apiKey)
        } else if (picked.kind === "clear-key") {
          this.ctx.providers.clearApiKey(picked.providerId)
        }
      }
      const updated = this.ctx.providers.selectProvider(target)
      this.ctx.agent.setProvider(updated.id)
      await this.ctx.agent.session.recordModel(updated.id, updated.model || undefined, updated.effort)
      this.refreshContextUsage()
      const modelHint = updated.model
        ? `Model: ${updated.model}`
        : "Model: (not selected — run /model to fetch & pick a model)"
      this.state.setNotice(
        `Provider switched to ${updated.label}\n${modelHint}   API Key: ${updated.maskedApiKey}`,
      )
      this.renderer.render(this.state)
      return
    }

    if (!this.runOverlay) return
    const picked = await this.runOverlay((signal) =>
      this.providerPicker.pickProvider(this.ctx.providers.listProviders(), signal),
    )
    if (!picked) return
    if (picked.kind === "clear-key") {
      const cleared = this.ctx.providers.clearApiKey(picked.providerId)
      this.state.setNotice(
        `API key cleared for ${cleared.label} (key: not set)`,
      )
      this.renderer.render(this.state)
      return
    }
    if (picked.kind === "set-key") {
      this.ctx.providers.setApiKey(picked.providerId, picked.apiKey)
    }
    const updated = this.ctx.providers.selectProvider(picked.providerId)
    this.ctx.agent.setProvider(updated.id)
    await this.ctx.agent.session.recordModel(updated.id, updated.model || undefined, updated.effort)
    this.refreshContextUsage()
    const modelHint = updated.model
      ? `Model: ${updated.model}`
      : "Model: (not selected — run /model to fetch & pick a model)"
    this.state.setNotice(
      `Provider switched to ${updated.label}\n${modelHint}   API Key: ${updated.maskedApiKey}`,
    )
    this.renderer.render(this.state)
  }

  private async handleModelCommand(arg: string): Promise<void> {
    const active = this.ctx.providers.getProvider(this.ctx.providers.activeProvider)
    if (!active.hasApiKey) {
      this.state.setNotice(
        `Provider "${active.id}" has no API key configured.\nRun /provider first to select a provider and enter your API key.`,
      )
      this.renderer.render(this.state)
      return
    }

    if (arg) {
      const updated = this.ctx.providers.setModel(arg)
      await this.ctx.agent.session.recordModel(updated.id, updated.model || undefined, updated.effort)
      this.refreshContextUsage()
      this.state.setNotice(`Model switched to ${updated.model} (${updated.id})`)
      this.renderer.render(this.state)
      return
    }

    if (!this.runOverlay) return
    this.state.setNotice(`Fetching models from ${active.label} (${active.baseUrl}/models)...`)
    this.renderer.render(this.state)

    let models: string[]
    try {
      models = await this.ctx.providers.fetchModels(active.id)
    } catch (error) {
      this.state.setNotice(`Failed to fetch models from ${active.label}: ${String(error)}`)
      this.renderer.render(this.state)
      return
    }

    if (models.length === 0) {
      this.state.setNotice(`No models returned by ${active.label}. You can set one manually via /model <model-id>.`)
      this.renderer.render(this.state)
      return
    }

    this.state.setNotice(undefined)
    const pickedModel = await this.runOverlay((signal) =>
      this.providerPicker.pickModel(active, models, signal),
    )
    if (!pickedModel) return
    const updated = this.ctx.providers.setModel(pickedModel)
    await this.ctx.agent.session.recordModel(updated.id, updated.model || undefined, updated.effort)
    this.refreshContextUsage()
    this.state.setNotice(`Model switched to ${updated.model} (${updated.id})`)
    this.renderer.render(this.state)
  }

  private async handleEffortCommand(arg: string): Promise<void> {
    if (arg) {
      const normalized = arg.trim().toLowerCase()
      if (!isReasoningEffort(normalized)) {
        this.state.setNotice(`Unsupported effort: ${arg}\nSupported levels: off, low, medium, high, max`)
        this.renderer.render(this.state)
        return
      }
      const updated = this.ctx.providers.setEffort(normalized)
      await this.ctx.agent.session.recordModel(updated.id, updated.model || undefined, updated.effort)
      this.refreshContextUsage()
      this.state.setNotice(`Reasoning effort set to: ${updated.effort}`)
      this.renderer.render(this.state)
      return
    }

    if (!this.runOverlay) return
    const picked = await this.runOverlay((signal) =>
      this.providerPicker.pickEffort(this.ctx.providers.effort, signal),
    )
    if (!picked) return
    const updated = this.ctx.providers.setEffort(picked)
    await this.ctx.agent.session.recordModel(updated.id, updated.model || undefined, updated.effort)
    this.refreshContextUsage()
    this.state.setNotice(`Reasoning effort set to: ${updated.effort}`)
    this.renderer.render(this.state)
  }

  private async handleModeCommand(arg: string): Promise<void> {
    if (arg) {
      const normalized = arg.trim().toLowerCase()
      if (!isApprovalMode(normalized)) {
        this.state.setNotice(`Unsupported mode: ${arg}\nSupported modes: default, auto`)
        this.renderer.render(this.state)
        return
      }
      saveApprovalMode(normalized)
      this.refreshContextUsage()
      this.state.setNotice(
        normalized === "auto"
          ? "Approval mode set to: auto (L0 rules + L1 safety reviewer, fail-closed to manual approval)"
          : "Approval mode set to: default (L0 rules + ask before sensitive operations)",
      )
      this.renderer.render(this.state)
      return
    }

    if (!this.runOverlay) return
    const picked = await this.runOverlay((signal) =>
      this.providerPicker.pickApprovalMode(loadApprovalMode(), signal),
    )
    if (!picked) return
    saveApprovalMode(picked)
    this.refreshContextUsage()
    this.state.setNotice(
      picked === "auto"
        ? "Approval mode set to: auto (L0 rules + L1 safety reviewer, fail-closed to manual approval)"
        : "Approval mode set to: default (L0 rules + ask before sensitive operations)",
    )
    this.renderer.render(this.state)
  }

  private async handleSandboxCommand(arg: string): Promise<void> {
    const trimmed = arg.trim().toLowerCase()
    const probe = probeSandbox(true)

    if (trimmed === "net on" || trimmed === "net off") {
      const allowNetwork = trimmed === "net on"
      const updated = saveSandboxNetwork(allowNetwork)
      this.refreshContextUsage()
      this.state.setNotice(
        `Sandbox network set to: ${updated.allowNetwork ? "on (allowed)" : "off (offline)"}  [mode: ${updated.mode}]`,
      )
      this.renderer.render(this.state)
      return
    }

    if (trimmed) {
      if (!isSandboxMode(trimmed)) {
        this.state.setNotice(
          `Unsupported sandbox setting: ${arg}\nUsage: /sandbox [off|workspace-write|read-only|net on|net off]`,
        )
        this.renderer.render(this.state)
        return
      }
      const updated = saveSandboxMode(trimmed)
      this.refreshContextUsage()
      const warn = updated.mode !== "off" && !probe.available
        ? `\nWarning (fail-loud): ${probe.reason}`
        : ""
      this.state.setNotice(
        `Sandbox mode set to: ${updated.mode}  (network: ${updated.allowNetwork ? "on" : "off"})${warn}`,
      )
      this.renderer.render(this.state)
      return
    }

    if (!this.runOverlay) return
    const current = loadSandboxConfig()
    const picked = await this.runOverlay((signal) =>
      this.providerPicker.pickSandboxMode(current, probe, signal),
    )
    if (!picked) return
    if (picked.kind === "network") {
      const updated = saveSandboxNetwork(picked.allowNetwork)
      this.refreshContextUsage()
      this.state.setNotice(
        `Sandbox network set to: ${updated.allowNetwork ? "on (allowed)" : "off (offline)"}  [mode: ${updated.mode}]`,
      )
      this.renderer.render(this.state)
      return
    }
    const updated = saveSandboxMode(picked.mode)
    this.refreshContextUsage()
    const warn = updated.mode !== "off" && !probe.available
      ? `\nWarning (fail-loud): ${probe.reason}`
      : ""
    this.state.setNotice(
      `Sandbox mode set to: ${updated.mode}  (network: ${updated.allowNetwork ? "on" : "off"})${warn}`,
    )
    this.renderer.render(this.state)
  }

  private handlePermissionsCommand(arg: string): void {
    const trimmed = arg.trim()
    if (!trimmed) {
      const rules = loadPermissionRules()
      const mode = loadApprovalMode()
      const fmt = (items: readonly string[]) => (items.length > 0 ? items.join(", ") : "(none)")
      this.state.setNotice([
        `L0 Permission Rules (mode: ${mode}, priority: deny > ask > allow)`,
        `Config file: ${settingsFilePath()}`,
        `  deny:  ${fmt(rules.deny)}`,
        `  ask:   ${fmt(rules.ask)}`,
        `  allow: ${fmt(rules.allow)}`,
        "Usage:",
        "  /permissions allow <rule>    e.g. /permissions allow bash:git status *",
        "  /permissions ask <rule>      e.g. /permissions ask bash:git push *",
        "  /permissions deny <rule>     e.g. /permissions deny bash:rm -rf *",
        "  /permissions remove <rule>",
      ].join("\n"))
      this.renderer.render(this.state)
      return
    }

    const spaceIdx = trimmed.search(/\s/)
    const action = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase()
    const rule = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx + 1).trim()
    if (!rule || !["allow", "ask", "deny", "remove"].includes(action)) {
      this.state.setNotice(
        "Usage: /permissions [allow|ask|deny|remove <rule>]\nExample: /permissions allow bash:git status *",
      )
      this.renderer.render(this.state)
      return
    }

    if (action === "remove") {
      const { removed } = removePermissionRule(rule)
      this.state.setNotice(
        removed
          ? `Removed permission rule: ${rule}`
          : `Permission rule not found: ${rule}`,
      )
      this.renderer.render(this.state)
      return
    }

    const { rule: saved } = addPermissionRule(action as "allow" | "ask" | "deny", rule)
    this.state.setNotice(`Saved L0 ${action} rule: ${saved}`)
    this.renderer.render(this.state)
  }

  private async handleClearCommand(): Promise<void> {
    if (this.hasActiveJobs()) {
      this.state.setNotice("Cannot clear session while background jobs are running.")
      this.renderer.render(this.state)
      return
    }
    const cwd = this.ctx.agent.session.cwd ?? process.cwd()
    const workspace = this.ctx.workspaceRegistry.create(cwd)
    const session = this.ctx.sessions.create({ cwd: workspace.path })
    this.ctx.sessions.select(session.sessionId)
    this.syncSessionModel(false)
    await syncSystemPromptSections(this.ctx)
    this.state.resetSession()
    this.syncState()
    this.state.setNotice(`Started a fresh session in ${workspace.path}`)
    this.renderer.render(this.state)
  }

  private async handleCompactCommand(arg: string): Promise<void> {
    const active = this.ctx.providers.getProvider(this.ctx.providers.activeProvider)
    if (!active.hasApiKey) {
      this.state.setNotice(
        `Provider "${active.id}" has no API key configured.\nRun /provider first to select a provider and enter your API key.`,
      )
      this.renderer.render(this.state)
      return
    }

    const abort = new AbortController()
    this.compactAbort = abort
    this.state.running = true
    this.state.setNotice(undefined)
    this.renderer.render(this.state)

    try {
      const outcome = await this.ctx.agent.compactNow({
        ...(arg ? { focus: arg } : {}),
        signal: abort.signal,
      })
      this.state.running = false
      this.syncState()
      if (!outcome.compacted) {
        if (outcome.reason === "empty") {
          this.state.setNotice("Nothing to compact: session has no messages yet.")
        } else if (outcome.reason === "already-compacted") {
          this.state.setNotice("Context is already compacted with no new messages.")
        } else {
          this.state.setNotice("Cannot compact while tool calls are still pending.")
        }
      } else {
        this.state.setNotice(
          `Compacted ${outcome.beforeMessages} message(s) into summary (~${outcome.beforeTokens} -> ~${outcome.afterTokens} tokens).`,
        )
      }
    } catch (error) {
      this.state.running = false
      this.syncState()
      this.state.setNotice(
        abort.signal.aborted
          ? "Compaction cancelled."
          : `Compaction failed: ${String(error)}`,
      )
    } finally {
      if (this.compactAbort === abort) {
        this.compactAbort = undefined
      }
      this.renderer.render(this.state)
    }
  }

  private async handleUndoCommand(): Promise<void> {
    try {
      const outcome = await this.ctx.agent.undoLastTurn()
      if (!outcome.undone) {
        if (outcome.reason === "empty") {
          this.state.setNotice("Nothing to undo in this session.")
        } else if (outcome.reason === "running") {
          this.state.setNotice("Cannot undo while a turn or compaction is running.")
        } else if (outcome.reason === "compacted") {
          this.state.setNotice("Cannot undo past a compacted summary.")
        } else {
          this.state.setNotice(
            `Cannot undo turn #${outcome.turn ?? "?"}: file snapshots from an earlier process run are unavailable.`,
          )
        }
        this.renderer.render(this.state)
        return
      }

      this.state.applyUndo(this.ctx.agent.session.lastTurnEndReason())
      this.syncState()
      const validCallIds = new Set(this.toolCalls().map((call) => call.id))
      for (const id of [...this.state.expandedTools]) {
        if (!id.startsWith("thinking:") && !validCallIds.has(id)) {
          this.state.expandedTools.delete(id)
        }
      }
      for (const id of [...this.state.subagentTraces.keys()]) {
        if (!validCallIds.has(id)) this.state.subagentTraces.delete(id)
      }

      const rawPrompt = outcome.userPrompt?.replace(/\s+/g, " ").trim() ?? ""
      const preview = rawPrompt
        ? ` ("${rawPrompt.length > 48 ? `${rawPrompt.slice(0, 48)}...` : rawPrompt}")`
        : ""
      const lines = [`Undid turn #${outcome.turn}${preview}`]
      if (outcome.restoredFiles.length > 0) {
        lines.push(`Reverted ${outcome.restoredFiles.length} file(s): ${outcome.restoredFiles.join(", ")}`)
      } else {
        lines.push("No workspace files were modified in that turn.")
      }
      if (outcome.untrackedBashCount > 0) {
        lines.push(
          `Note: ${outcome.untrackedBashCount} bash/job command(s) ran in that turn; shell side effects are not reverted.`,
        )
      }
      this.state.setNotice(lines.join("\n"))
      this.renderer.render(this.state)
    } catch (error) {
      this.state.setNotice(`Undo failed: ${String(error)}`)
      this.renderer.render(this.state)
    }
  }

  private async handleResumeCommand(): Promise<void> {
    if (this.hasActiveJobs()) {
      this.state.setNotice("Cannot manage or switch sessions while background jobs are running.")
      this.renderer.render(this.state)
      return
    }
    if (!this.runOverlay) return

    const choice = await this.runOverlay((signal) =>
      this.resumePicker.pick(
        {
          load: async () => {
            const [activeSessions, archivedSessions] = await Promise.all([
              this.ctx.sessions.list(undefined, { archived: false }),
              this.ctx.sessions.list(undefined, { archived: true }),
            ])
            return {
              currentSessionId: this.ctx.agent.session.sessionId,
              workspaces: this.ctx.workspaceRegistry.list(),
              activeSessions,
              archivedSessions,
            }
          },
          rename: (id, name) => this.ctx.sessions.rename(id, name),
          setArchived: async (id, archived) => {
            this.ctx.sessions.setArchived(id, archived)
          },
          deleteArchived: (id) => this.ctx.sessions.deleteArchived(id),
          removeWorkspace: async (cwd) => this.ctx.workspaceRegistry.remove(cwd),
        },
        signal,
      ),
    )

    if (!choice) return
    const isExistingSession = choice.kind === "open"
    if (choice.kind === "open") {
      await this.ctx.sessions.restore(choice.id)
    } else {
      const workspace = this.ctx.workspaceRegistry.create(choice.cwd)
      const session = this.ctx.sessions.create({
        cwd: workspace.path,
        name: choice.name,
      })
      this.ctx.sessions.select(session.sessionId)
    }

    const applied = this.syncSessionModel(isExistingSession)
    await syncSystemPromptSections(this.ctx)
    const session = this.ctx.agent.session
    const recoveryNotice = session.consumeRecoveryNotice()
    this.state.resetSession()
    this.state.restoreApprovalDecisions(session.approvalDecisions())
    this.syncState()
    const modelTag = applied.status.model
      ? `${applied.status.id} / ${applied.status.model}  [effort: ${applied.status.effort}]`
      : `${applied.status.id}  [effort: ${applied.status.effort}]`
    this.state.setNotice(
      recoveryNotice ?? `Switched to: ${session.sessionName}  (${session.cwd})\nModel: ${modelTag}`,
    )
    this.renderer.render(this.state)
  }
}
