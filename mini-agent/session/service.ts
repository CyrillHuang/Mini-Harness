import { existsSync, unlinkSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { randomUUID } from "node:crypto"
import { Service, type Context } from "@deepseek-ai/cordis"
import { readJsonSafeSync, writeJsonAtomicSync } from "../core/fs-atomic.js"
import { Session } from "./session.js"
import { SessionStore } from "./store.js"
import {
  agentStateDir,
  sessionPath,
  sessionsDir,
  validateSessionId,
  workspaceSessionPath,
} from "./storage-path.js"
import { SessionCatalog, type SessionSummary } from "./catalog.js"
import type { SessionLineage } from "../subagents/types.js"

declare module "@deepseek-ai/cordis" {
  interface Context {
    sessions: SessionPlugin
  }
}

export type SessionCreateOptions = {
  cwd: string
  name?: string
  id?: string
  lineage?: SessionLineage
}

export type SessionListOptions = {
  archived?: boolean
  includeSubagents?: boolean
}

type ManagedSession = {
  session: Session
  store: SessionStore
  createdAt: number
}

/** 管理当前进程中的 Session 和对应存储。 */
export class SessionPlugin extends Service {
  readonly catalog = new SessionCatalog()
  private readonly records = new Map<string, ManagedSession>()
  private readonly opening = new Map<string, Promise<Session>>()
  private readonly archiveFile: string
  private archived: Record<string, number> = {}
  private readonly deleting = new Set<string>()
  private deletionRunning = false
  private readonly deletionFile: string
  private currentSession?: Session
  private closed = false
  private closePromise?: Promise<void>

  constructor(ctx: Context) {
    super(ctx, "sessions")
    const stateDir = agentStateDir()
    this.archiveFile = join(stateDir, "archived-sessions.json")
    this.deletionFile = join(stateDir, "pending-session-deletion.json")

    this.archived = loadArchivedMap(this.archiveFile)
    const pendingDeletions = loadPendingDeletions(this.deletionFile)
    if (pendingDeletions) {
      this.finishDeletion(pendingDeletions)
    }

    ctx.effect(
      () => () => {
        void this.close()
      },
      "session stores",
    )
    ctx.effect(() => {
      const dispose = ctx.on("approval/decided", async (request, outcome) => {
        const session = this.currentSession
        if (!session) return
        await session.append({
          type: "approval/decided",
          data: {
            callId: request.callId,
            toolName: request.toolName,
            outcome,
          },
        })
      })
      return dispose
    }, "approval decisions")
  }

  /** 创建一个绑定到工作区的新 Session（按项目子目录存放）。 */
  create(options: SessionCreateOptions): Session {
    this.assertOpen()

    const id = options.id ?? `session-${randomUUID()}`
    const targetPath = workspaceSessionPath(options.cwd, id)
    if (
      this.records.has(id) ||
      existsSync(targetPath) ||
      existsSync(sessionPath(id))
    ) {
      throw new Error(`Session already exists: ${id}`)
    }

    const store = new SessionStore(targetPath)
    const session = new Session(store, {
      sessionId: id,
      sessionName: options.name?.trim() || "Untitled session",
      lineage: options.lineage,
    })
    session.bindCwd(options.cwd)
    this.records.set(id, { session, store, createdAt: Date.now() })
    return session
  }

  /** 选择当前 Agent 要使用的 Session；若上一会话为空白未落盘草稿，自动丢弃释放。 */
  select(sessionId: string): Session {
    this.assertOpen()

    if (this.isArchived(sessionId)) throw new Error("Restore archived session before using it")
    const managed = this.records.get(sessionId)
    if (!managed) throw new Error(`Unknown session: ${sessionId}`)
    const previous = this.currentSession
    this.currentSession = managed.session
    if (
      previous &&
      previous.sessionId !== managed.session.sessionId &&
      previous.entries().length === 0
    ) {
      const prevRecord = this.records.get(previous.sessionId)
      this.records.delete(previous.sessionId)
      if (prevRecord) void prevRecord.store.close().catch(() => undefined)
    }
    return managed.session
  }

  /** 打开一个已经持久化的 Session（并发去重，已归档会话保持只读）。 */
  async open(sessionId: string): Promise<Session> {
    this.assertOpen()

    if (this.deleting.has(sessionId)) throw new Error("Session is being deleted")
    const existing = this.records.get(sessionId)
    if (existing) return existing.session

    const inFlight = this.opening.get(sessionId)
    if (inFlight) return inFlight

    const promise = this.openFromDisk(sessionId).finally(() => {
      this.opening.delete(sessionId)
    })
    this.opening.set(sessionId, promise)
    return promise
  }

  private async openFromDisk(sessionId: string): Promise<Session> {
    const summary = await this.catalog.get(sessionId)
    if (!summary) throw new Error(`Unknown session: ${sessionId}`)

    const store = new SessionStore(summary.filePath)
    try {
      const session = Session.restore(store, await store.load())
      // 已归档会话保持只读，不因浏览触发恢复写盘。
      if (!this.isArchived(sessionId)) {
        await session.recoverInterruptedTurn()
      }
      this.assertOpen()
      this.records.set(sessionId, {
        session,
        store,
        createdAt: summary.createdAt,
      })
      return session
    } catch (error) {
      await store.close().catch(() => undefined)
      throw error
    }
  }

  /** 打开并选择一个已经持久化的 Session。 */
  async restore(sessionId: string): Promise<Session> {
    const session = await this.open(sessionId)
    return this.select(session.sessionId)
  }

  /** 查询某个根 Session 产生的内部子 Agent。 */
  async listSubagents(parentSessionId: string): Promise<SessionSummary[]> {
    this.assertOpen()
    const parent = await this.open(parentSessionId)
    const cataloged = new Set<string>()
    for (const entry of parent.entries()) {
      if (entry.type === "subagent/catalog") cataloged.add(entry.data.childSessionId)
    }
    const children = await this.catalog.listChildren(parentSessionId)
    return children.filter((child) => cataloged.has(child.id))
  }

  /** 按父 Session 校验后读取一个内部 child 的完整历史。 */
  async openSubagent(parentSessionId: string, childSessionId: string): Promise<Session> {
    this.assertOpen()

    const existing = this.records.get(childSessionId)
    if (existing) {
      if (existing.session.parentSession !== parentSessionId) {
        throw new Error(`Subagent is not owned by Session: ${childSessionId}`)
      }
      return existing.session
    }

    const parent = await this.open(parentSessionId)
    const cataloged = parent.entries().some((entry) => {
      if (entry.type !== "subagent/catalog") return false
      return entry.data.childSessionId === childSessionId
    })
    if (!cataloged) throw new Error(`Child Session is not cataloged: ${childSessionId}`)

    const summary = await this.catalog.getChild(parentSessionId, childSessionId)
    if (!summary) throw new Error(`Unknown child Session: ${childSessionId}`)

    const store = new SessionStore(summary.filePath)
    try {
      const session = Session.restore(store, await store.load())
      if (session.parentSession !== parentSessionId) {
        throw new Error(`Subagent lineage mismatch: ${childSessionId}`)
      }
      this.records.set(childSessionId, {
        session,
        store,
        createdAt: summary.createdAt,
      })
      return session
    } catch (error) {
      await store.close().catch(() => undefined)
      throw error
    }
  }

  /** 修改 Session 名称并追加持久化事件。 */
  async rename(sessionId: string, name: string): Promise<void> {
    this.assertOpen()
    if (this.isArchived(sessionId)) throw new Error("Archived session is read-only")
    const session = await this.open(sessionId)
    await session.rename(name)
  }

  /** 返回当前选中的 Session。 */
  currentOrUndefined(): Session | undefined {
    this.assertOpen()
    return this.currentSession
  }

  /** 返回当前选中的 Session；未选择时抛错。 */
  current(): Session {
    this.assertOpen()
    if (!this.currentSession) {
      throw new Error("No current session selected")
    }
    return this.currentSession
  }

  /** 获取当前进程中已经登记的 Session。 */
  get(sessionId: string): Session | undefined {
    return this.records.get(sessionId)?.session
  }

  /** 列出内存和磁盘中属于指定 workspace 的 Session。 */
  async list(cwd?: string, options: SessionListOptions = {}): Promise<SessionSummary[]> {
    this.assertOpen()

    const disk = await this.catalog.list(cwd)
    const diskById = new Map(disk.map((summary) => [summary.id, summary]))

    for (const { session, store } of this.records.values()) {
      if (this.deleting.has(session.sessionId)) continue
      const entries = session.entries()
      const first = entries[0]
      const last = entries[entries.length - 1]
      if (
        !first ||
        first.type !== "session/start" ||
        !last ||
        session.parentSession !== undefined
      ) continue
      const diskSummary = diskById.get(session.sessionId)
      const updatedAt = Math.max(last.time, diskSummary?.updatedAt ?? 0)
      await this.catalog.register({
        id: session.sessionId,
        name: session.sessionName,
        cwd: session.cwd ?? "",
        ...session.lineage(),
        filePath: store.filePath,
        createdAt: first.time,
        updatedAt,
      })
    }

    const refreshedDisk = await this.catalog.list(cwd)
    const memory = [...this.records.values()]
      // 未写入任何事件的空白草稿会话不进入历史列表，避免启动后直接 /resume 残留空 Untitled。
      .filter(({ session }) => session.entries().length > 0)
      .map(({ session, store, createdAt }) => ({
        id: session.sessionId,
        name: session.sessionName,
        cwd: session.cwd ?? "",
        ...session.lineage(),
        filePath: store.filePath,
        createdAt: session.entries()[0]?.time ?? createdAt,
        updatedAt: session.entries().at(-1)?.time ?? createdAt,
      }))
      .filter((summary) => cwd === undefined || summary.cwd === cwd)

    const merged = new Map(refreshedDisk.map((summary) => [summary.id, summary]))
    for (const summary of memory) {
      const existing = merged.get(summary.id)
      merged.set(
        summary.id,
        existing
          ? { ...summary, updatedAt: Math.max(summary.updatedAt, existing.updatedAt) }
          : summary,
      )
    }

    return [...merged.values()]
      .filter((summary) => !this.deleting.has(summary.id))
      .filter((summary) => this.isArchived(summary.id) === !!options.archived)
      .map((summary) => ({
        ...summary,
        ...(this.archived[summary.id] !== undefined
          ? { archivedAt: this.archived[summary.id] }
          : {}),
      }))
      .filter((summary) => options.includeSubagents || summary.parentSession === undefined)
      .sort((left, right) =>
        right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
      )
  }

  private finishDeletion(items: PendingDeletionItem[]): void {
    const root = resolve(sessionsDir())
    for (const item of items) {
      validateSessionId(item.id)
      const target = resolve(item.filePath)
      const rel = relative(root, target)
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error(`Deletion target outside sessions directory: ${item.filePath}`)
      }
    }
    for (const item of items) {
      try {
        unlinkSync(item.filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
    const next = { ...this.archived }
    for (const item of items) {
      delete next[item.id]
      this.records.delete(item.id)
    }
    writeJsonAtomicSync(this.archiveFile, next)
    this.archived = next
    try {
      unlinkSync(this.deletionFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }

  async deleteArchived(id: string): Promise<void> {
    this.assertOpen()
    if (!this.isArchived(id)) throw new Error("Only archived sessions can be deleted")
    if (this.deletionRunning || this.deleting.size > 0) {
      throw new Error("A deletion is already in progress; restart to retry interrupted cleanup")
    }
    this.deletionRunning = true
    try {
      const targetFiles = new Map<string, string>()
      const rootSummary = await this.catalog.get(id)
      const rootRecord = this.records.get(id)
      targetFiles.set(id, rootRecord?.store.filePath ?? rootSummary?.filePath ?? sessionPath(id))

      for (const parent of targetFiles.keys()) {
        for (const child of await this.catalog.listChildren(parent)) {
          targetFiles.set(child.id, child.filePath)
        }
        for (const { session, store } of this.records.values()) {
          if (session.parentSession === parent) {
            targetFiles.set(session.sessionId, store.filePath)
          }
        }
      }

      const items: PendingDeletionItem[] = [...targetFiles.entries()].map(
        ([sessionId, filePath]) => ({ id: validateSessionId(sessionId), filePath }),
      )
      for (const item of items) this.deleting.add(item.id)

      for (const item of items) await this.records.get(item.id)?.store.close()
      writeJsonAtomicSync(this.deletionFile, items)
      this.finishDeletion(items)
      if (this.currentSession && targetFiles.has(this.currentSession.sessionId)) {
        this.currentSession = undefined
      }
      await this.catalog.list() // Reconcile removed files with the persisted index.
    } finally {
      this.deletionRunning = false
      if (!existsSync(this.deletionFile)) this.deleting.clear()
    }
  }

  isArchived(id: string): boolean {
    return Object.hasOwn(this.archived, id)
  }

  setArchived(id: string, archived: boolean): void {
    this.assertOpen()
    if (this.deleting.has(id)) throw new Error("Session is being deleted")
    if (!this.records.has(id) && !this.catalog.has(id) && !existsSync(sessionPath(id))) {
      throw new Error("Unknown session")
    }
    const next = { ...this.archived }
    if (archived) next[id] = Date.now()
    else delete next[id]
    writeJsonAtomicSync(this.archiveFile, next)
    this.archived = next
    if (archived && this.currentSession?.sessionId === id) {
      this.currentSession = undefined
    }
  }

  /** 关闭所有 SessionStore，并阻止新的 Session 创建。 */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closePromise = Promise.all(
      [...this.records.values()].map(({ store }) => store.close()),
    ).then(() => {
      this.currentSession = undefined
      this.records.clear()
    })
    return this.closePromise
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Session service is closed")
  }
}

function loadArchivedMap(filePath: string): Record<string, number> {
  const raw = readJsonSafeSync(filePath)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const result: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      result[key] = value
    }
  }
  return result
}

type PendingDeletionItem = {
  id: string
  filePath: string
}

function loadPendingDeletions(filePath: string): PendingDeletionItem[] | undefined {
  const raw = readJsonSafeSync(filePath)
  if (!Array.isArray(raw)) return undefined
  const items: PendingDeletionItem[] = []
  for (const item of raw) {
    if (typeof item === "string" && item.length > 0) {
      items.push({ id: item, filePath: sessionPath(item) })
    } else if (
      item &&
      typeof item === "object" &&
      typeof (item as PendingDeletionItem).id === "string" &&
      typeof (item as PendingDeletionItem).filePath === "string"
    ) {
      items.push({
        id: (item as PendingDeletionItem).id,
        filePath: (item as PendingDeletionItem).filePath,
      })
    }
  }
  return items
}
