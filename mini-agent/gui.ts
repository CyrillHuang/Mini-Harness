import { randomUUID } from "node:crypto"
import { Service, type Context } from "@deepseek-ai/cordis"
import type { JobSnapshot } from "./jobs/types.js"
import { startGuiServer } from "./gui/server.js"
import type { ApprovalOutcome, ApprovalRequest } from "./tools/permission.js"
import type { Message } from "./types.js"

/** 浏览器刷新、重连和实时更新共用的完整显示快照。 */
export type GuiState = {
  pendingText: string
  pendingUserText: string
  notice?: string
  approvals: Array<ApprovalRequest & { id: string }>
  decisions: Array<{ callId: string; outcome: ApprovalOutcome }>
  jobs: JobSnapshot[]
  archived: boolean
  backgroundBusy: boolean
  unreadSessions: string[]
  canSwitch: boolean
  status: "idle" | "running"
  switchingSession: boolean
  session: {
    id: string
    name: string
    cwd: string | undefined
    messages: Message[]
  } | null
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    gui: GuiPlugin
  }
}

/**
 * 浏览器 GUI 的接入插件，消费现有运行时服务。
 * 管理交互状态与事件驱动的 HTTP/SSE，不负责创建或销毁 Agent。
 */
export class GuiPlugin extends Service {
  static inject = ["agent", "workspaceRegistry", "sessions", "approval", "jobs"]
  private viewedId?: string
  private readonly unread = new Set<string>()
  private readonly stateListeners = new Set<() => void>()
  private switchingSession = false
  private pendingText = ""
  private pendingUserText = ""
  private notice?: string
  private assistantSeq = 0
  private userSeq = 0
  private submitting = false
  private serverStart?: Promise<string>
  private readonly approvals = new Map<string, {
    request: ApprovalRequest
    resolve: (outcome: ApprovalOutcome) => void
  }>()

  constructor(ctx: Context) {
    super(ctx, "gui")
    ctx.effect(() => {
      const disposers = [
        ctx.on("agent/turn-start", () => {
          this.notice = undefined
          this.notify()
        }),
        ctx.on("agent/assistant-delta", (delta) => {
          this.syncDraft()
          if (delta.text) {
            this.pendingText += delta.text
            this.notify()
          }
        }),
        ctx.on("agent/assistant-attempt-discard", () => {
          this.pendingText = ""
          this.notify()
        }),
        ctx.on("agent/turn-end", ({ reason }) => {
          this.markUnread()
          this.pendingText = ""
          this.notice = reason.kind === "error"
            ? reason.error
            : reason.kind === "aborted" || reason.kind === "blocked"
              ? reason.reason
              : reason.kind === "max-tokens"
                ? "Stopped: output token limit reached."
                : undefined
          this.notify()
        }),
        ctx.on("tool/call", () => this.notify()),
        ctx.on("tools/result", () => this.notify()),
        ctx.on("approval/request", (request) => new Promise<ApprovalOutcome>((resolve) => {
          this.approvals.set(randomUUID(), { request, resolve })
          this.markUnread()
          this.notify()
        })),
        ctx.on("approval/cancelled", (request) => {
          for (const [id, item] of this.approvals) {
            if (item.request.callId === request.callId) {
              this.approvals.delete(id)
              item.resolve("cancelled")
              this.notify()
              break
            }
          }
        }),
        ctx.on("approval/decided", () => this.notify()),
        ctx.jobs.onDone(() => this.notify()),
      ]
      return () => {
        for (const item of this.approvals.values()) item.resolve("unavailable")
        this.approvals.clear()
        this.stateListeners.clear()
        for (const dispose of disposers) dispose()
      }
    }, "gui interaction")
  }

  /** 订阅状态变更（供 SSE 事件驱动推送使用）。 */
  subscribe(listener: () => void): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.stateListeners) {
      try {
        listener()
      } catch {
        // 单个观察者异常不影响其他客户端。
      }
    }
  }

  private markUnread(): void {
    const id = this.ctx.sessions.currentOrUndefined()?.sessionId
    if (id && this.viewedId && this.viewedId !== id) this.unread.add(id)
  }

  async viewSession(id: string): Promise<GuiState> {
    const session = await this.ctx.sessions.open(id)
    this.viewedId = id
    this.unread.delete(id)
    const recovery = session.consumeRecoveryNotice()
    if (recovery) this.notice = recovery
    this.notify()
    return this.getState()
  }

  async deleteArchivedSession(id: string): Promise<void> {
    this.assertCanSwitch()
    if (this.approvals.size) throw new Error("An approval is pending")
    this.switchingSession = true
    this.notify()
    try {
      await this.ctx.sessions.deleteArchived(id)
      if (this.viewedId === id) this.viewedId = ""
      this.unread.delete(id)
    } finally {
      this.switchingSession = false
      this.notify()
    }
  }

  async archiveSession(id: string, archived: boolean): Promise<void> {
    if (this.switchingSession) throw new Error("Session is busy")
    this.switchingSession = true
    this.notify()
    try {
      await this.ctx.sessions.open(id)
      if (archived && this.ctx.sessions.currentOrUndefined()?.sessionId === id) {
        this.assertRuntimeIdle()
        if (this.submitting || this.approvals.size) throw new Error("Session is busy")
      }
      this.ctx.sessions.setArchived(id, archived)
      this.unread.delete(id)
      if (archived && this.viewedId === id) this.viewedId = ""
    } finally {
      this.switchingSession = false
      this.notify()
    }
  }

  async start(port = 4317): Promise<string> {
    if (!this.serverStart) {
      this.serverStart = startGuiServer(this.ctx, this, port).catch((error) => {
        this.serverStart = undefined
        throw error
      })
    }
    return this.serverStart
  }

  async listSessions(cwd: string) {
    const workspace = this.ctx.workspaceRegistry.create(cwd)
    return this.ctx.sessions.list(workspace.path)
  }

  async listSubagents(sessionId: string) {
    return this.ctx.sessions.listSubagents(sessionId)
  }

  async renameSession(id: string, name: string): Promise<void> {
    if (!name.trim()) throw new Error("Session name must not be empty")
    await this.ctx.sessions.rename(id, name)
    this.notify()
  }

  killJob(id: string): void {
    this.ctx.jobs.kill(id)
    this.notify()
  }

  sendMessage(text: string): void {
    this.ctx.fiber.assertActive()
    if (this.switchingSession || this.submitting || this.ctx.agent.status !== "idle") {
      throw new Error("Agent is busy")
    }
    this.assertRuntimeIdle()
    if (this.viewedId === "" || (this.viewedId && this.ctx.sessions.isArchived(this.viewedId))) {
      throw new Error("Select an active session first")
    }
    if (this.viewedId && this.viewedId !== this.ctx.sessions.currentOrUndefined()?.sessionId) {
      this.ctx.sessions.select(this.viewedId)
      this.selected()
    }
    this.ctx.sessions.current()
    if (!text.trim()) throw new Error("Message must not be empty")
    this.syncDraft()
    this.pendingUserText = text
    this.notice = undefined
    this.submitting = true
    this.notify()
    void this.ctx.agent.run({ userText: text })
      .catch((error: unknown) => {
        this.notice = String(error)
      })
      .finally(() => {
        this.submitting = false
        this.pendingUserText = ""
        this.notify()
      })
  }

  cancel(): void {
    this.ctx.agent.cancel("user stopped")
    for (const [id] of this.approvals) this.respondApproval(id, "cancelled")
    this.notify()
  }

  respondApproval(id: string, outcome: ApprovalOutcome): void {
    if (!["allowed-once", "rejected", "cancelled"].includes(outcome)) {
      throw new Error("Invalid approval outcome")
    }
    const pending = this.approvals.get(id)
    if (!pending) throw new Error("Approval already resolved or unknown")
    this.approvals.delete(id)
    pending.resolve(outcome)
    this.notify()
  }

  private syncDraft(): void {
    const entries = this.ctx.sessions.currentOrUndefined()?.entries() ?? []
    const assistant = entries.findLast((entry) => entry.type === "assistant/message")?.seq ?? 0
    const user = entries.findLast((entry) => entry.type === "user/message")?.seq ?? 0
    if (assistant !== this.assistantSeq) this.pendingText = ""
    if (user !== this.userSeq) this.pendingUserText = ""
    this.assistantSeq = assistant
    this.userSeq = user
  }

  private selected(): void {
    this.viewedId = this.ctx.sessions.current().sessionId
    this.unread.delete(this.viewedId)
    this.pendingText = this.pendingUserText = ""
    this.assistantSeq = this.userSeq = 0
    this.notice = this.ctx.sessions.current().consumeRecoveryNotice()
    this.syncDraft()
  }

  /** 创建并选择新会话；路径由工作区服务校验并规范化。 */
  createSession(cwd: string, name?: string): GuiState {
    this.assertCanSwitch()
    const workspace = this.ctx.workspaceRegistry.create(cwd)
    const session = this.ctx.sessions.create({ cwd: workspace.path, name })
    this.ctx.sessions.select(session.sessionId)
    this.selected()
    this.notify()
    return this.getState()
  }

  /** 加载历史后再选择，失败时保留原来的当前会话。 */
  async openSession(sessionId: string): Promise<GuiState> {
    this.assertCanSwitch()
    this.switchingSession = true
    this.notify()
    try {
      const session = await this.ctx.sessions.open(sessionId)
      // 磁盘读取期间运行时可能被其他入口唤醒，选择前再次检查。
      this.ctx.fiber.assertActive()
      this.assertRuntimeIdle()
      this.ctx.sessions.select(session.sessionId)
      this.selected()
    } finally {
      this.switchingSession = false
      this.notify()
    }
    return this.getState()
  }

  /** 只读快照，不消费恢复提示，也不向外暴露可变的 Session 对象。 */
  getState(): GuiState {
    this.ctx.fiber.assertActive()
    const active = this.ctx.sessions.currentOrUndefined()
    const session = this.viewedId !== undefined ? this.ctx.sessions.get(this.viewedId) : active
    const viewingActive = session?.sessionId === active?.sessionId
    const allJobs = this.ctx.jobs.list()
    const activeJobs = allJobs.some((job) => job.status === "running" || job.status === "stopping")
    const busy = this.submitting || this.ctx.agent.status !== "idle" || activeJobs
    this.syncDraft()
    return {
      archived: !!session && this.ctx.sessions.isArchived(session.sessionId),
      backgroundBusy: busy && !viewingActive,
      unreadSessions: [...this.unread],
      pendingText: viewingActive ? this.pendingText : "",
      pendingUserText: viewingActive ? this.pendingUserText : "",
      notice: viewingActive || this.viewedId === session?.sessionId ? this.notice : undefined,
      approvals: (viewingActive ? [...this.approvals] : []).map(([id, item]) => ({ id, ...item.request })),
      decisions: [...(session?.approvalDecisions() ?? [])].map(([callId, item]) => ({ callId, outcome: item.outcome })),
      jobs: allJobs,
      canSwitch: !this.switchingSession && !this.submitting && this.ctx.agent.status === "idle" && !activeJobs,
      status: viewingActive ? this.ctx.agent.status : "idle",
      switchingSession: this.switchingSession,
      session: session ? {
        id: session.sessionId,
        name: session.sessionName,
        cwd: session.cwd,
        messages: structuredClone(session.messages()),
      } : null,
    }
  }

  private assertCanSwitch(): void {
    this.ctx.fiber.assertActive()
    if (this.switchingSession || this.submitting) throw new Error("Session is busy")
    this.assertRuntimeIdle()
  }

  private assertRuntimeIdle(): void {
    if (this.ctx.agent.status !== "idle") {
      throw new Error("Cannot switch session while Agent is running")
    }
    if (this.ctx.jobs.list().some((job) =>
      job.status === "running" || job.status === "stopping")) {
      throw new Error("Cannot switch session while background jobs are active")
    }
  }
}
