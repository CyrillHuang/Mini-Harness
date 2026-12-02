import { existsSync } from "node:fs"
import { lstat, readFile, rmdir, unlink } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { writeFileAtomic } from "../core/fs-atomic.js"
import type { ToolExecution, ToolExecutionResult } from "../types.js"

const MAX_SNAPSHOT_TURNS_PER_SESSION = 20

type FileBaseline =
  | Readonly<{
      path: string
      existed: true
      content: Buffer
      mode: number
    }>
  | Readonly<{
      path: string
      existed: false
      createdDirs: readonly string[]
    }>

type TurnSnapshot = {
  readonly sessionId: string
  readonly turn: number
  readonly files: Map<string, FileBaseline>
  untrackedBashCount: number
}

export type UndoSnapshotRestoreResult = Readonly<{
  restoredFiles: string[]
  untrackedBashCount: number
}>

/**
 * 记录每个 Turn 内 write / edit 修改前的原始文件快照，支持一键无损回滚。
 * 子 Agent 可通过 forwardTo 将文件变更归并到父会话当前活跃 Turn 的快照中。
 */
export class TurnUndoTracker {
  private readonly snapshotsBySession = new Map<string, Map<number, TurnSnapshot>>()
  private active?: TurnSnapshot
  private forwardTarget?: TurnUndoTracker

  /** 将子 Agent 运行期的文件写入快照转发归并到父级 Tracker 当前活跃的 Turn。 */
  forwardTo(parent: TurnUndoTracker): void {
    this.forwardTarget = parent.rootTarget()
  }

  beginTurn(sessionId: string, turn: number): void {
    if (this.forwardTarget) return
    this.active = {
      sessionId,
      turn,
      files: new Map(),
      untrackedBashCount: 0,
    }
  }

  commitTurn(sessionId: string, turn: number): void {
    if (this.forwardTarget) return
    const active = this.active
    if (!active || active.sessionId !== sessionId || active.turn !== turn) return
    this.active = undefined

    let sessionMap = this.snapshotsBySession.get(sessionId)
    if (!sessionMap) {
      sessionMap = new Map()
      this.snapshotsBySession.set(sessionId, sessionMap)
    }
    sessionMap.set(turn, active)

    while (sessionMap.size > MAX_SNAPSHOT_TURNS_PER_SESSION) {
      const oldestKey = sessionMap.keys().next().value
      if (oldestKey === undefined) break
      sessionMap.delete(oldestKey)
    }
  }

  hasSnapshot(sessionId: string, turn: number): boolean {
    return this.snapshotsBySession.get(sessionId)?.has(turn) === true
  }

  interceptToolExecute(
    exec: ToolExecution,
    next: () => Promise<ToolExecutionResult>,
    fallbackCwd?: string,
  ): Promise<ToolExecutionResult> {
    return this.rootTarget().captureAroundTool(exec, next, fallbackCwd)
  }

  /** 按快照将指定 Turn 修改或创建的文件原子恢复到该轮开始前的状态。 */
  async restoreTurn(
    sessionId: string,
    turn: number,
    workspaceCwd?: string,
  ): Promise<UndoSnapshotRestoreResult> {
    const sessionMap = this.snapshotsBySession.get(sessionId)
    const snapshot = sessionMap?.get(turn)
    if (!snapshot) {
      return { restoredFiles: [], untrackedBashCount: 0 }
    }

    const restoredFiles: string[] = []
    for (const [filePath, baseline] of snapshot.files) {
      if (baseline.existed) {
        await writeFileAtomic(filePath, baseline.content, { mode: baseline.mode })
      } else {
        await unlink(filePath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        })
        for (const dir of baseline.createdDirs) {
          await rmdir(dir).catch(() => undefined)
        }
      }
      restoredFiles.push(formatDisplayPath(filePath, workspaceCwd))
    }

    sessionMap?.delete(turn)
    return {
      restoredFiles,
      untrackedBashCount: snapshot.untrackedBashCount,
    }
  }

  private rootTarget(): TurnUndoTracker {
    let target: TurnUndoTracker = this
    while (target.forwardTarget) {
      target = target.forwardTarget
    }
    return target
  }

  private async captureAroundTool(
    exec: ToolExecution,
    next: () => Promise<ToolExecutionResult>,
    fallbackCwd?: string,
  ): Promise<ToolExecutionResult> {
    const active = this.active
    if (!active) return next()

    if (exec.name === "bash" || exec.name === "job_start") {
      const result = await next()
      if (!result.isError) active.untrackedBashCount += 1
      return result
    }

    if (exec.name !== "write" && exec.name !== "edit") {
      return next()
    }

    const baseCwd = exec.cwd ?? fallbackCwd ?? process.cwd()
    const targetPath = extractPathArg(exec.arguments, baseCwd)
    if (!targetPath || active.files.has(targetPath)) {
      return next()
    }

    const baseline = await captureBaseline(targetPath, baseCwd)
    const result = await next()
    if (!result.isError && !active.files.has(targetPath)) {
      active.files.set(targetPath, baseline)
    }
    return result
  }
}

function extractPathArg(rawArgs: string, cwd: string): string | undefined {
  try {
    const parsed = JSON.parse(rawArgs) as { path?: unknown }
    if (typeof parsed.path !== "string" || parsed.path.length === 0) return undefined
    return resolve(cwd, parsed.path)
  } catch {
    return undefined
  }
}

async function captureBaseline(filePath: string, cwd: string): Promise<FileBaseline> {
  try {
    const info = await lstat(filePath)
    if (info.isFile()) {
      const content = await readFile(filePath)
      return {
        path: filePath,
        existed: true,
        content,
        mode: info.mode,
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }

  return {
    path: filePath,
    existed: false,
    createdDirs: collectNonExistentAncestors(filePath, cwd),
  }
}

function collectNonExistentAncestors(filePath: string, cwd: string): string[] {
  const root = resolve(cwd)
  const dirs: string[] = []
  let current = dirname(resolve(filePath))
  while (current !== root && isInsideRoot(root, current)) {
    if (existsSync(current)) break
    dirs.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return dirs
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function formatDisplayPath(filePath: string, cwd?: string): string {
  if (!cwd) return filePath
  const rel = relative(resolve(cwd), resolve(filePath))
  if (!rel || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    return filePath
  }
  return rel
}
