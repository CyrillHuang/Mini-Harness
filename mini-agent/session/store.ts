import { appendFile, mkdir, readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import type { LogEntry } from "./session.js"

/** 按顺序把 Session 事件追加到 JSONL 文件。 */
export class SessionStore {
  readonly filePath: string
  private directoryReady?: Promise<void>
  private pending: Promise<void> = Promise.resolve()
  private closed = false
  private closePromise?: Promise<void>

  constructor(filePath: string) {
    this.filePath = resolve(filePath)
  }

  append(entry: LogEntry): Promise<void> {
    if (this.closed) return Promise.reject(new Error("session store is closed"))

    const write = this.pending.then(async () => {
      await this.ensureDirectory()
      await appendFile(
        this.filePath,
        JSON.stringify(entry) + "\n",
        "utf8",
      )
    })
    // 吸收单次写入错误，避免队列永久停留在 rejected 状态。
    this.pending = write.then(() => undefined, () => undefined)
    return write
  }

  /** 读取并解析 JSONL 中的全部事件；容忍崩溃残留的最后一条不完整行。 */
  async load(): Promise<LogEntry[]> {
    await this.pending

    let source: string
    try {
      source = await readFile(this.filePath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Session file not found: ${this.filePath}`)
      }
      throw error
    }

    const rawLines = source.split(/\r?\n/)
    let lastNonEmptyIndex = -1
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
      if ((rawLines[i] ?? "").trim().length > 0) {
        lastNonEmptyIndex = i
        break
      }
    }

    const entries: LogEntry[] = []
    for (let index = 0; index < rawLines.length; index += 1) {
      const line = rawLines[index] ?? ""
      if (line.trim().length === 0) continue
      try {
        entries.push(JSON.parse(line) as LogEntry)
      } catch (error) {
        if (index === lastNonEmptyIndex && entries.length > 0) {
          console.warn(
            `Ignoring truncated trailing JSONL line at ${this.filePath}:${index + 1}`,
          )
          break
        }
        throw new Error(
          `Invalid Session JSON at ${this.filePath}:${index + 1}: ${String(error)}`,
        )
      }
    }
    return entries
  }

  private ensureDirectory(): Promise<void> {
    if (!this.directoryReady) {
      this.directoryReady = mkdir(dirname(this.filePath), { recursive: true })
        .then(() => undefined)
        .catch((error) => {
          this.directoryReady = undefined
          throw error
        })
    }
    return this.directoryReady
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closed = true
      this.closePromise = this.pending
    }
    return this.closePromise
  }
}
