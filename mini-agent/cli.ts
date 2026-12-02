import { resolve } from "node:path"
import { isSupportedProvider, type SupportedProviderId } from "./llm/providers.js"
import { isApprovalMode, type ApprovalMode } from "./tools/permission-rules.js"

export type SessionStartMode = "new" | "continue" | "resume"

export type CliOptions = Readonly<{
  help: boolean
  cwd: string
  sessionMode: SessionStartMode
  sessionId?: string
  headless: boolean
  prompt?: string
  json: boolean
  provider?: SupportedProviderId
  model?: string
  approvalMode?: ApprovalMode
  maxSteps?: number
}>

export class CliUsageError extends Error {
  readonly exitCode = 2
  constructor(message: string) {
    super(message)
    this.name = "CliUsageError"
  }
}

export const CLI_HELP_TEXT = `Mini-Harness — Terminal-native, event-sourced AI Agent runtime

Usage:
  mini-agent [options]
  mini-agent -p "<prompt>" [--json] [options]
  cat error.log | mini-agent -p "Analyze this error"

Options:
  -p, --print [prompt]      Run in non-interactive headless mode (reads stdin if piped)
      --json                Emit structured NDJSON event stream (requires -p/--print)
  -c, --continue            Continue the most recent session in the target directory
  -r, --resume [sessionId]  Open session picker in target directory (or restore sessionId)
      --cwd <dir>           Working directory for the session (default: current directory)
      --provider <name>     Temporary provider override: qwen | deepseek
      --model <id>          Temporary model override (does not modify settings.json)
      --mode <mode>         Temporary approval mode: default | auto
      --max-steps <n>       Maximum agent tool-loop steps per turn (positive integer)
  -h, --help                Show this help message
`

/**
 * 纯函数解析 CLI 参数（零副作用、无全局配置写入）。
 * 非法参数组合或取值抛出 CliUsageError（退出码 2）。
 */
export function parseCliArgs(
  argv: readonly string[],
  baseCwd = process.cwd(),
): CliOptions {
  let help = false
  let cwd = resolve(baseCwd)
  let continueLatest = false
  let resumeFlag = false
  let sessionId: string | undefined
  let headless = false
  let printPrompt: string | undefined
  let json = false
  let provider: SupportedProviderId | undefined
  let model: string | undefined
  let approvalMode: ApprovalMode | undefined
  let maxSteps: number | undefined
  const positionals: string[] = []

  const takeRequiredValue = (flag: string, inline: string | undefined, index: number): { value: string; nextIndex: number } => {
    if (inline !== undefined) {
      if (!inline.trim()) throw new CliUsageError(`Option ${flag} requires a non-empty value.`)
      return { value: inline, nextIndex: index }
    }
    const next = argv[index + 1]
    if (next === undefined || next.startsWith("-")) {
      throw new CliUsageError(`Option ${flag} requires a value.`)
    }
    return { value: next, nextIndex: index + 1 }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!
    if (raw === "--") {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (!raw.startsWith("-") || raw === "-") {
      positionals.push(raw)
      continue
    }

    const eqIndex = raw.startsWith("--") ? raw.indexOf("=") : -1
    const flag = eqIndex >= 0 ? raw.slice(0, eqIndex) : raw
    const inline = eqIndex >= 0 ? raw.slice(eqIndex + 1) : undefined

    if (flag === "-h" || flag === "--help") {
      help = true
      continue
    }
    if (flag === "-c" || flag === "--continue") {
      if (inline !== undefined) throw new CliUsageError(`Option ${flag} does not accept a value.`)
      continueLatest = true
      continue
    }
    if (flag === "--json") {
      if (inline !== undefined) throw new CliUsageError(`Option ${flag} does not accept a value.`)
      json = true
      continue
    }
    if (flag === "-r" || flag === "--resume") {
      resumeFlag = true
      if (inline !== undefined) {
        if (!inline.trim()) throw new CliUsageError(`Option ${flag} session ID must not be empty.`)
        sessionId = inline.trim()
      } else {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith("-")) {
          sessionId = next.trim()
          i += 1
        }
      }
      continue
    }
    if (flag === "-p" || flag === "--print") {
      headless = true
      if (inline !== undefined) {
        printPrompt = inline
      } else {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith("-")) {
          printPrompt = next
          i += 1
        }
      }
      continue
    }
    if (flag === "--cwd") {
      const taken = takeRequiredValue(flag, inline, i)
      cwd = resolve(baseCwd, taken.value)
      i = taken.nextIndex
      continue
    }
    if (flag === "--provider") {
      const taken = takeRequiredValue(flag, inline, i)
      if (!isSupportedProvider(taken.value)) {
        throw new CliUsageError(`Unknown provider "${taken.value}". Expected "qwen" or "deepseek".`)
      }
      provider = taken.value
      i = taken.nextIndex
      continue
    }
    if (flag === "--model") {
      const taken = takeRequiredValue(flag, inline, i)
      if (!taken.value.trim()) throw new CliUsageError("Option --model requires a non-empty model ID.")
      model = taken.value.trim()
      i = taken.nextIndex
      continue
    }
    if (flag === "--mode") {
      const taken = takeRequiredValue(flag, inline, i)
      if (!isApprovalMode(taken.value)) {
        throw new CliUsageError(`Unknown approval mode "${taken.value}". Expected "default" or "auto".`)
      }
      approvalMode = taken.value
      i = taken.nextIndex
      continue
    }
    if (flag === "--max-steps") {
      const taken = takeRequiredValue(flag, inline, i)
      const parsed = Number(taken.value)
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new CliUsageError(`Invalid --max-steps "${taken.value}". Expected a positive integer.`)
      }
      maxSteps = parsed
      i = taken.nextIndex
      continue
    }

    throw new CliUsageError(`Unknown option: ${flag}. Run with --help to see supported options.`)
  }

  if (help) {
    return {
      help: true,
      cwd,
      sessionMode: "new",
      headless,
      json,
    }
  }

  if (continueLatest && resumeFlag) {
    throw new CliUsageError("Options -c/--continue and -r/--resume cannot be used together.")
  }

  if (json && !headless) {
    throw new CliUsageError("Option --json requires headless mode (-p/--print).")
  }

  if (headless && resumeFlag && !sessionId) {
    throw new CliUsageError("Option -r/--resume in headless mode requires an explicit session ID.")
  }

  let prompt = printPrompt
  if (positionals.length > 0) {
    if (!headless) {
      throw new CliUsageError(`Unexpected argument "${positionals[0]}". Use -p "<prompt>" for headless mode.`)
    }
    const extra = positionals.join(" ")
    prompt = prompt !== undefined ? `${prompt} ${extra}` : extra
  }

  const sessionMode: SessionStartMode = continueLatest
    ? "continue"
    : resumeFlag
      ? "resume"
      : "new"

  return {
    help: false,
    cwd,
    sessionMode,
    ...(sessionId ? { sessionId } : {}),
    headless,
    ...(prompt !== undefined ? { prompt } : {}),
    json,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(approvalMode ? { approvalMode } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
  }
}

/** 合并命令行 prompt 与管道 stdin 内容，生成最终喂给 Agent 的用户指令。 */
export function composeHeadlessPrompt(
  promptArg?: string,
  stdinText?: string,
): string | undefined {
  const prompt = promptArg?.trim() ?? ""
  const piped = stdinText?.trimEnd() ?? ""
  const hasPiped = piped.trim().length > 0

  if (prompt && hasPiped) {
    return `${prompt}\n\n<stdin>\n${piped}\n</stdin>`
  }
  if (prompt) return prompt
  if (hasPiped) return piped.trim()
  return undefined
}
