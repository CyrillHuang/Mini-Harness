import { createHash } from "node:crypto"
import { resolve } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import type { SessionPlugin } from "../session/service.js"
import { undoneTurnNumbers } from "../session/projection.js"

const EMPTY_SET: ReadonlySet<number> = new Set()

type FileStateEntry = Readonly<{
  turn?: number
  sha256: string
}>

function hashText(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex")
}

/**
 * 追踪当前会话中已读取或已写入文件的精确内容摘要（自动剔除已被 /undo 撤销的轮次）：
 * 1. 对已存在的文件，未先 read（或由本会话 write 创建）则禁止直接 write / edit；
 * 2. 若外部编辑器在最后一次 read/write 后改动了该文件，拒绝盲目覆盖并提示重新 read。
 */
export class FileStateTracker {
  private readonly records = new Map<string, Map<string, FileStateEntry[]>>()

  constructor(private readonly ctx?: Context) {}

  recordContent(filePath: string, content: string): void {
    const { scopeKey, activeTurn } = this.resolveScope()
    const key = resolve(filePath)
    let byFile = this.records.get(scopeKey)
    if (!byFile) {
      byFile = new Map()
      this.records.set(scopeKey, byFile)
    }
    const stack = byFile.get(key) ?? []
    stack.push({
      ...(activeTurn !== undefined ? { turn: activeTurn } : {}),
      sha256: hashText(content),
    })
    if (stack.length > 32) stack.shift()
    byFile.set(key, stack)
  }

  validateBeforeModify(
    filePath: string,
    displayPath: string,
    currentDiskContent: string,
  ): string | undefined {
    const { scopeKey, undoneTurns } = this.resolveScope()
    const stack = this.records.get(scopeKey)?.get(resolve(filePath))
    const latestActive = stack
      ? [...stack]
          .reverse()
          .find((item) => item.turn === undefined || !undoneTurns.has(item.turn))
      : undefined

    if (!latestActive) {
      return `Cannot modify existing file "${displayPath}" before reading it. Call read on "${displayPath}" first.`
    }

    const currentSha = hashText(currentDiskContent)
    if (latestActive.sha256 !== currentSha) {
      return `File "${displayPath}" has been modified externally since it was last read. Call read on "${displayPath}" again before editing.`
    }

    return undefined
  }

  private resolveScope(): {
    scopeKey: string
    activeTurn?: number
    undoneTurns: ReadonlySet<number>
  } {
    try {
      const sessions = this.ctx?.get("sessions") as SessionPlugin | undefined
      const current = sessions?.currentOrUndefined()
      if (!current) {
        return { scopeKey: "__default__", undoneTurns: EMPTY_SET }
      }
      const entries = current.entries()
      return {
        scopeKey: current.sessionId,
        activeTurn: current.interruptedActivity()?.turn,
        undoneTurns: undoneTurnNumbers(entries),
      }
    } catch {
      return { scopeKey: "__default__", undoneTurns: EMPTY_SET }
    }
  }
}
