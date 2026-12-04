import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JobService } from "../jobs/service.js"
import type { JobOwner } from "../jobs/types.js"
import type { Tool } from "../types.js"
import { loadSandboxConfig } from "./permission-rules.js"
import { confineBashCommand } from "./sandbox.js"

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const HEAD_OUTPUT_CHARS = 16 * 1024
const TAIL_OUTPUT_CHARS = 32 * 1024
const MAX_FOREGROUND_OUTPUT_CHARS = HEAD_OUTPUT_CHARS + TAIL_OUTPUT_CHARS
const MAX_SPILL_CHARS = 2 * 1024 * 1024
const SIGKILL_GRACE_MS = 3_000

export function createBashTool(
  jobs?: JobService,
  getOwner?: () => JobOwner | undefined,
): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "bash",
        description: jobs
          ? "Execute a shell command and return its output. Set run_in_background for long-running commands."
          : "Execute a shell command and return its output.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Command to execute" },
            description: { type: "string", description: "Short explanation of the command" },
            timeout_ms: {
              type: "integer",
              description: "Maximum execution time in milliseconds (default: 120000, max: 600000)",
            },
            ...(jobs ? {
              run_in_background: {
                type: "boolean",
                description: "Run in the background and return a job id immediately",
              },
            } : {}),
          },
          required: ["command", "description"],
          additionalProperties: false,
        },
      },
    },
    async execute(args, signal, cwd) {
      const {
        command,
        description,
        timeout_ms: timeoutMs,
        run_in_background: background,
      } = args as {
        command: string
        description: string
        timeout_ms?: number
        run_in_background?: boolean
      }

      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)) {
        throw new Error(`timeout_ms must be between 1 and ${MAX_TIMEOUT_MS}`)
      }

      if (background) {
        if (!jobs || !getOwner) {
          throw new Error("Background jobs are unavailable")
        }
        const owner = getOwner()
        if (!owner) throw new Error("Background jobs require an active agent")
        signal?.throwIfAborted()
        const label = description.trim() ? `${description.trim()} ($ ${command})` : command
        const job = jobs.start({
          kind: "bash",
          label,
          owner,
          run: ({ signal: jobSignal, write }) => runSpawnedCommand({
            command,
            cwd,
            signal: jobSignal,
            timeoutMs,
            onChunk: write,
          }),
        })
        return JSON.stringify({ kind: "background", jobId: job.id })
      }

      const collector = createForegroundCollector()
      await runSpawnedCommand({
        command,
        cwd,
        signal,
        timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
        onChunk: collector.push,
        formatErrorOutput: collector.finish,
      })
      return collector.finish()
    },
  }
}

function createForegroundCollector() {
  let totalChars = 0
  let head = ""
  let tail = ""
  let spillBuffer = ""
  let spillTruncated = false

  return {
    push(chunk: string): void {
      if (!chunk) return
      totalChars += chunk.length

      if (head.length < HEAD_OUTPUT_CHARS) {
        head += chunk.slice(0, HEAD_OUTPUT_CHARS - head.length)
      }

      if (chunk.length >= TAIL_OUTPUT_CHARS) {
        tail = chunk.slice(-TAIL_OUTPUT_CHARS)
      } else {
        tail = (tail + chunk).slice(-TAIL_OUTPUT_CHARS)
      }

      if (spillBuffer.length < MAX_SPILL_CHARS) {
        const remaining = MAX_SPILL_CHARS - spillBuffer.length
        spillBuffer += chunk.slice(0, remaining)
        if (chunk.length > remaining) spillTruncated = true
      } else {
        spillTruncated = true
      }
    },
    finish(): string {
      if (totalChars <= MAX_FOREGROUND_OUTPUT_CHARS) {
        return spillBuffer
      }
      let spillPath: string | undefined
      try {
        spillPath = join(tmpdir(), `mini-agent-bash-${randomUUID().slice(0, 8)}.log`)
        const content = spillTruncated
          ? `${spillBuffer}\n\n[Spill file truncated at ${MAX_SPILL_CHARS} characters; total output was ${totalChars} characters]\n`
          : spillBuffer
        writeFileSync(spillPath, content, "utf8")
      } catch {
        spillPath = undefined
      }
      const omitted = Math.max(0, totalChars - head.length - tail.length)
      const locationNote = spillPath
        ? `; full output saved to ${spillPath} (use read to inspect)`
        : ""
      return `${head}\n\n[... omitted ${omitted} characters${locationNote} ...]\n\n${tail}`
    },
  }
}

function killProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, sig)
      return
    } catch {
      // Fall back to direct pid kill if process group no longer exists.
    }
  }
  try {
    process.kill(pid, sig)
  } catch {
    // Process already exited.
  }
}

function runSpawnedCommand(options: {
  command: string
  cwd: string | undefined
  signal: AbortSignal | undefined
  timeoutMs: number | undefined
  onChunk: (chunk: string) => void
  formatErrorOutput?: () => string
}): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason ?? new Error("Command aborted"))
      return
    }

    let spec: ReturnType<typeof confineBashCommand>
    try {
      spec = confineBashCommand(options.command, options.cwd, loadSandboxConfig())
    } catch (error) {
      reject(error)
      return
    }

    const child = spawn(spec.command, spec.args, {
      cwd: options.cwd,
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    })

    let settled = false
    let timedOut = false
    let killEscalation: ReturnType<typeof setTimeout> | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let tailOutput = ""

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (killEscalation) clearTimeout(killEscalation)
      options.signal?.removeEventListener("abort", onAbort)
    }

    const terminate = () => {
      killProcessGroup(child.pid, "SIGTERM")
      killEscalation ??= setTimeout(() => {
        killProcessGroup(child.pid, "SIGKILL")
      }, SIGKILL_GRACE_MS)
      killEscalation.unref?.()
    }

    const onAbort = () => {
      terminate()
    }

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true })
    }

    if (options.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        terminate()
      }, options.timeoutMs)
      timeoutTimer.unref?.()
    }

    const handleData = (chunk: Buffer | string) => {
      const text = String(chunk)
      options.onChunk(text)
      tailOutput = (tailOutput + text).slice(-4096)
    }
    child.stdout?.on("data", handleData)
    child.stderr?.on("data", handleData)

    child.once("error", (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })

    child.once("close", (code, exitSignal) => {
      if (settled) return
      settled = true
      cleanup()

      if (options.signal?.aborted) {
        reject(options.signal.reason ?? new Error("Command aborted"))
        return
      }
      if (timedOut) {
        const formatted = (options.formatErrorOutput ? options.formatErrorOutput() : tailOutput).trim()
        const suffix = formatted ? `\n${formatted}` : ""
        reject(new Error(`Command timed out after ${options.timeoutMs}ms${suffix}`))
        return
      }
      if (code === 0) {
        resolve()
        return
      }
      const detail = code !== null ? `exit code ${code}` : `signal ${exitSignal ?? "unknown"}`
      const formatted = (options.formatErrorOutput ? options.formatErrorOutput() : tailOutput).trim()
      const suffix = formatted ? `:\n${formatted}` : ""
      reject(new Error(`Command failed (${detail})${suffix}`))
    })
  })
}
