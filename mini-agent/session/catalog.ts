import { readdir, readFile, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { writeJsonAtomic } from "../core/fs-atomic.js"
import { isSessionLineage } from "../core/utils.js"
import {
  sessionCatalogPath,
  sessionPath,
  sessionsDir,
  workspaceSessionPath,
} from "./storage-path.js"

export type SessionSummary = Readonly<{
  id: string
  name: string
  cwd: string
  parentSession?: string
  delegationDepth: number
  filePath: string
  createdAt: number
  updatedAt: number
  archivedAt?: number
}>

type CatalogFile = {
  version: 1
  sessions: SessionSummary[]
}

type FileCacheEntry = {
  size: number
  mtimeMs: number
  summary?: SessionSummary
}

/** 维护根 Session 摘要索引；子 Agent 通过父 Session 目录查询。 */
export class SessionCatalog {
  readonly filePath: string
  private readonly directory: string
  private readonly env: NodeJS.ProcessEnv
  private readonly records = new Map<string, SessionSummary>()
  private readonly fileCache = new Map<string, FileCacheEntry>()
  private loaded = false
  private loading?: Promise<void>
  private writing: Promise<void> = Promise.resolve()

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env
    this.filePath = sessionCatalogPath(env)
    this.directory = sessionsDir(env)
  }

  /** 列出磁盘上属于指定 workspace 的 Session。 */
  async list(cwd?: string): Promise<SessionSummary[]> {
    await this.ensureLoaded()
    const changed = await this.scanDisk()
    if (changed) await this.persist()

    return [...this.records.values()]
      .filter((summary) => cwd === undefined || summary.cwd === cwd)
      .sort((left, right) =>
        right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
      )
  }

  /** 同步检查某个 Session ID 是否已在当前内存索引中。 */
  has(sessionId: string): boolean {
    return this.records.has(sessionId)
  }

  /** 获取指定 Session 的磁盘摘要。 */
  async get(sessionId: string): Promise<SessionSummary | undefined> {
    await this.ensureLoaded()
    const changed = await this.scanDisk()
    if (changed) await this.persist()
    return this.records.get(sessionId)
  }

  /** 列出某个父 Session 的内部子 Agent，不混入普通 Session catalog。 */
  async listChildren(parentSessionId: string): Promise<SessionSummary[]> {
    const summaries = await this.readDiskSummaries()
    return summaries
      .filter((summary) => summary.parentSession === parentSessionId)
      .sort((left, right) =>
        left.createdAt - right.createdAt || left.id.localeCompare(right.id),
      )
  }

  /** 通过父 Session 校验并读取一个内部 child。 */
  async getChild(
    parentSessionId: string,
    childSessionId: string,
  ): Promise<SessionSummary | undefined> {
    const summary = (await this.readDiskSummaries())
      .find((candidate) =>
        candidate.id === childSessionId && candidate.parentSession === parentSessionId,
      )
    return summary
  }

  /** 登记一个已经产生事件的 Session。 */
  async register(summary: SessionSummary): Promise<void> {
    if (summary.parentSession !== undefined) {
      throw new Error("child Session must be discovered through its parent")
    }
    await this.ensureLoaded()
    const previous = this.records.get(summary.id)
    if (previous && sameSummary(previous, summary)) return
    this.records.set(summary.id, summary)
    await this.persist()
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (!this.loading) {
      this.loading = this.loadCatalog().finally(() => {
        this.loading = undefined
      })
    }
    await this.loading
  }

  private async loadCatalog(): Promise<void> {
    try {
      const source = await readFile(this.filePath, "utf8")
      const value = JSON.parse(source) as Partial<CatalogFile>
      if (value.version !== 1 || !Array.isArray(value.sessions)) {
        console.warn(`Rebuilding invalid Session catalog: ${this.filePath}`)
        this.records.clear()
      } else {
        for (const candidate of value.sessions) {
          const summary = normalizeSummary(candidate)
          if (summary) this.records.set(summary.id, summary)
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT") {
        // 索引损坏时自动从磁盘 JSONL 重建，不阻断启动。
        console.warn(`Rebuilding unreadable Session catalog (${this.filePath}): ${String(error)}`)
        this.records.clear()
      }
    }
    this.loaded = true
  }

  private async scanDisk(): Promise<boolean> {
    const summaries = await this.readDiskSummaries()
    const diskIds = new Set<string>()
    let changed = false
    for (const summary of summaries) {
      if (summary.parentSession !== undefined) continue
      diskIds.add(summary.id)
      const previous = this.records.get(summary.id)
      if (!previous || !sameSummary(previous, summary)) {
        this.records.set(summary.id, summary)
        changed = true
      }
    }

    for (const id of this.records.keys()) {
      if (!diskIds.has(id)) {
        this.records.delete(id)
        changed = true
      }
    }
    return changed
  }

  private async readDiskSummaries(): Promise<SessionSummary[]> {
    let files
    try {
      files = await readdir(this.directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.fileCache.clear()
        return []
      }
      throw error
    }

    const seenPaths = new Set<string>()
    const summaries: SessionSummary[] = []
    const jsonlFiles: string[] = []

    for (const entry of files) {
      const fullPath = resolve(this.directory, entry.name)
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        // 兼容旧版平铺在 sessions/ 下的会话文件。
        jsonlFiles.push(fullPath)
      } else if (entry.isDirectory()) {
        // 读取按项目分目录存放的 sessions/<project-bucket>/*.jsonl。
        let nested
        try {
          nested = await readdir(fullPath, { withFileTypes: true })
        } catch {
          continue
        }
        for (const child of nested) {
          if (child.isFile() && child.name.endsWith(".jsonl")) {
            jsonlFiles.push(resolve(fullPath, child.name))
          }
        }
      }
    }

    for (const fullPath of jsonlFiles) {
      seenPaths.add(fullPath)
      const summary = await this.readSummaryCached(fullPath)
      if (summary) summaries.push(summary)
    }

    for (const cachedPath of this.fileCache.keys()) {
      if (!seenPaths.has(cachedPath)) this.fileCache.delete(cachedPath)
    }
    return summaries
  }

  private async readSummaryCached(filePath: string): Promise<SessionSummary | undefined> {
    let fileStat
    try {
      fileStat = await stat(filePath)
    } catch {
      this.fileCache.delete(filePath)
      return undefined
    }

    const cached = this.fileCache.get(filePath)
    if (
      cached &&
      cached.size === fileStat.size &&
      cached.mtimeMs === fileStat.mtimeMs
    ) {
      return cached.summary
    }

    const summary = await readSummary(filePath, fileStat.mtimeMs, this.env)
    this.fileCache.set(filePath, {
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      summary,
    })
    return summary
  }

  private persist(): Promise<void> {
    const write = this.writing.then(async () => {
      const value: CatalogFile = {
        version: 1,
        sessions: [...this.records.values()].sort((left, right) =>
          left.id.localeCompare(right.id),
        ),
      }
      await writeJsonAtomic(this.filePath, value)
    })
    this.writing = write.then(() => undefined, () => undefined)
    return write
  }
}

async function readSummary(
  filePath: string,
  mtimeMs: number,
  env: NodeJS.ProcessEnv,
): Promise<SessionSummary | undefined> {
  let source: string
  try {
    source = await readFile(filePath, "utf8")
  } catch {
    return undefined
  }

  const lines = source.split(/\r?\n/).filter((line) => line.trim().length > 0)
  const firstLine = lines[0]
  if (!firstLine) return undefined

  let record: unknown
  try {
    record = JSON.parse(firstLine)
  } catch {
    return undefined
  }

  if (!record || typeof record !== "object") return undefined
  const candidate = record as {
    type?: unknown
    data?: {
      sessionId?: unknown
      sessionName?: unknown
      cwd?: unknown
      parentSession?: unknown
      delegationDepth?: unknown
    }
    time?: unknown
  }
  const data = candidate.data
  const time = candidate.time
  const delegationDepth = data?.delegationDepth ?? 0
  if (
    !data ||
    candidate.type !== "session/start" ||
    typeof data.sessionId !== "string" ||
    typeof data.sessionName !== "string" ||
    typeof data.cwd !== "string" ||
    !isSessionLineage(data.parentSession, delegationDepth) ||
    typeof time !== "number" ||
    !Number.isSafeInteger(time)
  ) return undefined

  let expectedWorkspacePath: string
  let expectedLegacyPath: string
  try {
    expectedWorkspacePath = workspaceSessionPath(data.cwd, data.sessionId, env)
    expectedLegacyPath = sessionPath(data.sessionId, env)
  } catch {
    return undefined
  }
  const actualPath = resolve(filePath)
  if (
    actualPath !== resolve(expectedWorkspacePath) &&
    actualPath !== resolve(expectedLegacyPath)
  ) return undefined

  let sessionName = data.sessionName
  let lastEventTime = time
  for (const line of lines.slice(1)) {
    let next: unknown
    try {
      next = JSON.parse(line)
    } catch {
      continue
    }
    if (!next || typeof next !== "object") continue
    const entry = next as {
      type?: unknown
      time?: unknown
      data?: { sessionId?: unknown; sessionName?: unknown }
    }
    if (typeof entry.time === "number" && Number.isSafeInteger(entry.time) && entry.time > lastEventTime) {
      lastEventTime = entry.time
    }
    if (
      entry.type === "session/rename" &&
      entry.data?.sessionId === data.sessionId &&
      typeof entry.data.sessionName === "string" &&
      entry.data.sessionName.trim().length > 0
    ) {
      sessionName = entry.data.sessionName
    }
  }

  return {
    id: data.sessionId,
    name: sessionName,
    cwd: data.cwd,
    ...(typeof data.parentSession === "string"
      ? { parentSession: data.parentSession }
      : {}),
    delegationDepth: Number(delegationDepth),
    filePath: resolve(filePath),
    createdAt: time,
    updatedAt: Math.max(lastEventTime, mtimeMs),
  }
}

function normalizeSummary(value: unknown): SessionSummary | undefined {
  if (!value || typeof value !== "object") return undefined
  const summary = value as Partial<SessionSummary> & { delegationDepth?: unknown }
  const delegationDepth = summary.delegationDepth ?? 0
  if (!(
    typeof summary.id === "string" &&
    typeof summary.name === "string" &&
    typeof summary.cwd === "string" &&
    isSessionLineage(summary.parentSession, delegationDepth) &&
    typeof summary.filePath === "string" &&
    Number.isSafeInteger(summary.createdAt) &&
    typeof summary.updatedAt === "number"
  )) return undefined
  return {
    id: summary.id,
    name: summary.name,
    cwd: summary.cwd,
    ...(summary.parentSession ? { parentSession: summary.parentSession } : {}),
    delegationDepth: Number(delegationDepth),
    filePath: summary.filePath,
    createdAt: Number(summary.createdAt),
    updatedAt: summary.updatedAt,
  }
}

function sameSummary(left: SessionSummary, right: SessionSummary): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.cwd === right.cwd &&
    left.parentSession === right.parentSession &&
    left.delegationDepth === right.delegationDepth &&
    left.filePath === right.filePath &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt
  )
}
