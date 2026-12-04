import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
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
  const sessionCwds = new Map<string, { baseCwd: string; currentCwd: string }>()

  const cwdKey = () => getOwner?.()?.sessionId ?? "__default__"

  const resolveEffectiveCwd = (baseCwd: string): string => {
    const entry = sessionCwds.get(cwdKey())
    if (entry && entry.baseCwd === baseCwd && isExistingDirectory(entry.currentCwd)) {
      return entry.currentCwd
    }
    return baseCwd
  }

  const recordPersistedCwd = (baseCwd: string, nextCwd: string | undefined): void => {
    if (!nextCwd || !isExistingDirectory(nextCwd)) return
    sessionCwds.set(cwdKey(), { baseCwd, currentCwd: nextCwd })
  }

  return {
    schema: {
      type: "function",
      function: {
        name: "bash",
        description: jobs
          ? "Execute a shell command and return its output (working directory persists across calls within a session). Set run_in_background for long-running commands."
          : "Execute a shell command and return its output (working directory persists across calls within a session).",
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

      const baseCwd = resolve(cwd ?? process.cwd())
      const effectiveCwd = resolveEffectiveCwd(baseCwd)

      if (background) {
        if (!jobs || !getOwner) {
          throw new Error("Background jobs are unavailable")
        }
        const owner = getOwner()
        if (!owner) throw new Error("Background jobs require an active agent")
        signal?.throwIfAborted()
        const label = description.trim() ? `${description.trim()} ($ ${command})` : command
        const bgCommand =
          process.platform !== "win32" && effectiveCwd !== baseCwd && command.trim().length > 0
            ? `cd ${posixShellQuote(effectiveCwd)} || exit $?\n${command}`
            : command
        const job = jobs.start({
          kind: "bash",
          label,
          owner,
          run: ({ signal: jobSignal, write }) => runSpawnedCommand({
            command: bgCommand,
            cwd: baseCwd,
            signal: jobSignal,
            timeoutMs,
            onChunk: write,
          }),
        })
        return JSON.stringify({ kind: "background", jobId: job.id })
      }

      const trackCwd = process.platform !== "win32" && command.trim().length > 0
      const sentinel = trackCwd ? createCwdSentinel() : undefined
      const wrappedCommand = sentinel
        ? wrapCommandWithCwdCapture(command, baseCwd, effectiveCwd, sentinel)
        : command
      const collector = createForegroundCollector(sentinel)
      await runSpawnedCommand({
        command: wrappedCommand,
        cwd: baseCwd,
        signal,
        timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
        onChunk: collector.push,
        formatErrorOutput: () => {
          const res = collector.finish()
          recordPersistedCwd(baseCwd, res.cwd)
          return res.output
        },
      })
      const finished = collector.finish()
      recordPersistedCwd(baseCwd, finished.cwd)
      return finished.output
    },
  }
}

type CwdSentinel = Readonly<{
  prefix: string
  suffix: string
  pattern: RegExp
}>

function createCwdSentinel(): CwdSentinel {
  const token = randomUUID().replace(/-/g, "")
  const prefix = `__MINI_CWD_${token}__`
  const suffix = "__MINI_CWD_END__"
  return {
    prefix,
    suffix,
    pattern: new RegExp(`\\r?\\n?${prefix}([^\\r\\n]*)${suffix}\\r?\\n?`),
  }
}

function wrapCommandWithCwdCapture(
  command: string,
  baseCwd: string,
  effectiveCwd: string,
  sentinel: CwdSentinel,
): string {
  const cdPrefix = effectiveCwd !== baseCwd
    ? `cd ${posixShellQuote(effectiveCwd)} || exit $?\n`
    : ""
  return (
    `${cdPrefix}{\n${command}\n}\n` +
    `__mini_rc=$?\n` +
    `printf '\\n${sentinel.prefix}%s${sentinel.suffix}\\n' "$(pwd -P)"\n` +
    `exit $__mini_rc`
  )
}

function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function createForegroundCollector(sentinel?: CwdSentinel) {
  let totalChars = 0
  let head = ""
  let tail = ""
  let spillBuffer = ""
  let spillTruncated = false
  let cached: { output: string; cwd?: string } | undefined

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
    finish(): { output: string; cwd?: string } {
      if (cached) return cached

      let extractedCwd: string | undefined
      let sentinelChars = 0
      if (sentinel) {
        const tailMatch = tail.match(sentinel.pattern)
        if (tailMatch) {
          extractedCwd = tailMatch[1]?.trim() || undefined
          sentinelChars = tailMatch[0].length
          tail = tail.replace(sentinel.pattern, "")
        }
        head = head.replace(sentinel.pattern, "")
        spillBuffer = spillBuffer.replace(sentinel.pattern, "")
      }

      const effectiveTotalChars = Math.max(0, totalChars - sentinelChars)
      if (effectiveTotalChars <= MAX_FOREGROUND_OUTPUT_CHARS) {
        cached = { output: spillBuffer, cwd: extractedCwd }
        return cached
      }

      let spillPath: string | undefined
      try {
        spillPath = join(tmpdir(), `mini-agent-bash-${randomUUID().slice(0, 8)}.log`)
        const content = spillTruncated
          ? `${spillBuffer}\n\n[Spill file truncated at ${MAX_SPILL_CHARS} characters; total output was ${effectiveTotalChars} characters]\n`
          : spillBuffer
        writeFileSync(spillPath, content, "utf8")
      } catch {
        spillPath = undefined
      }
      const omitted = Math.max(0, effectiveTotalChars - head.length - tail.length)
      const locationNote = spillPath
        ? `; full output saved to ${spillPath} (use read to inspect)`
        : ""
      cached = {
        output: `${head}\n\n[... omitted ${omitted} characters${locationNote} ...]\n\n${tail}`,
        cwd: extractedCwd,
      }
      return cached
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
