import { statSync } from "node:fs"
import { join, posix, relative, resolve } from "node:path"
import { readJsonSafeSync, writeJsonAtomicSync } from "../core/fs-atomic.js"
import { agentStateDir } from "../session/storage-path.js"
import type { ToolExecution } from "../types.js"

export type PermissionAction = "deny" | "ask" | "allow"
export type ApprovalMode = "default" | "auto"

export const APPROVAL_MODES: readonly ApprovalMode[] = ["default", "auto"]
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "default"

export function isApprovalMode(value: string): value is ApprovalMode {
  return value === "default" || value === "auto"
}

export type PermissionRules = Readonly<{
  deny: readonly string[]
  ask: readonly string[]
  allow: readonly string[]
}>

export type PermissionEvaluation = Readonly<{
  decision: PermissionAction
  rule: string
}>

const EMPTY_RULES: PermissionRules = Object.freeze({
  deny: [],
  ask: [],
  allow: [],
})

const FILE_TOOLS = new Set(["read", "write", "edit", "list", "glob", "grep"])

/**
 * 含 shell 控制符、子命令替换或重定向的复合命令不允许被单条 allow 规则自动放行，
 * 防止类似 "git status && rm -rf /" 绕过 "bash:git status*"。
 */
const UNSAFE_SHELL_ALLOW_PATTERN = /(&&|\|\||[;|\n\r`<>]|\$\()/

/** 返回用户级 settings.json 路径（跨平台基于 os.homedir()）。 */
export function settingsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentStateDir(env), "settings.json")
}

let cachedFile: {
  path: string
  mtimeMs: number
  rules: PermissionRules
  mode: ApprovalMode
} | undefined

function loadCachedSettings(env: NodeJS.ProcessEnv = process.env): {
  rules: PermissionRules
  mode: ApprovalMode
} {
  const file = settingsFilePath(env)
  let mtimeMs = -1
  try {
    mtimeMs = statSync(file).mtimeMs
  } catch {
    cachedFile = undefined
    return { rules: EMPTY_RULES, mode: DEFAULT_APPROVAL_MODE }
  }
  if (cachedFile && cachedFile.path === file && cachedFile.mtimeMs === mtimeMs) {
    return { rules: cachedFile.rules, mode: cachedFile.mode }
  }
  const raw = readJsonSafeSync(file)
  const rules = extractPermissionRules(raw)
  const mode = extractApprovalMode(raw)
  cachedFile = { path: file, mtimeMs, rules, mode }
  return { rules, mode }
}

/** 读取 settings.json 中的 L0 permissions 规则（按文件 mtimeMs 缓存，手改文件即刻生效）。 */
export function loadPermissionRules(env: NodeJS.ProcessEnv = process.env): PermissionRules {
  return loadCachedSettings(env).rules
}

/** 读取 settings.json 中的审批模式（默认 default）。 */
export function loadApprovalMode(env: NodeJS.ProcessEnv = process.env): ApprovalMode {
  return loadCachedSettings(env).mode
}

/** 原子写入审批模式到 settings.json，保留其它字段。 */
export function saveApprovalMode(
  mode: ApprovalMode,
  env: NodeJS.ProcessEnv = process.env,
): ApprovalMode {
  const file = settingsFilePath(env)
  const existing = readSettingsObject(file)
  writeJsonAtomicSync(file, {
    ...existing,
    version: 1,
    approvalMode: mode,
  })
  cachedFile = undefined
  return mode
}

/** 原子写入 permissions 段到 settings.json，保留 defaultProvider / defaultEffort / models 等其它配置。 */
export function savePermissionRules(
  rules: PermissionRules,
  env: NodeJS.ProcessEnv = process.env,
): PermissionRules {
  const file = settingsFilePath(env)
  const existing = readSettingsObject(file)
  const normalized: PermissionRules = Object.freeze({
    deny: dedupeRules(rules.deny),
    ask: dedupeRules(rules.ask),
    allow: dedupeRules(rules.allow),
  })
  writeJsonAtomicSync(file, {
    ...existing,
    version: 1,
    permissions: {
      deny: [...normalized.deny],
      ask: [...normalized.ask],
      allow: [...normalized.allow],
    },
  })
  cachedFile = undefined
  return normalized
}

/** 新增一条 L0 规则（自动去重并从其它 bucket 移除同一规则，避免自相矛盾）。 */
export function addPermissionRule(
  action: PermissionAction,
  rawRule: string,
  env: NodeJS.ProcessEnv = process.env,
): { rule: string; rules: PermissionRules } {
  const rule = normalizeRuleText(rawRule)
  if (!rule) throw new Error("Permission rule must not be empty")
  const current = loadPermissionRules(env)
  const next = {
    deny: current.deny.filter((r) => r !== rule),
    ask: current.ask.filter((r) => r !== rule),
    allow: current.allow.filter((r) => r !== rule),
  }
  next[action].push(rule)
  return { rule, rules: savePermissionRules(next, env) }
}

/** 从 deny / ask / allow 中移除指定规则。 */
export function removePermissionRule(
  rawRule: string,
  env: NodeJS.ProcessEnv = process.env,
): { removed: boolean; rules: PermissionRules } {
  const rule = normalizeRuleText(rawRule)
  const current = loadPermissionRules(env)
  const next = {
    deny: current.deny.filter((r) => r !== rule),
    ask: current.ask.filter((r) => r !== rule),
    allow: current.allow.filter((r) => r !== rule),
  }
  const removed =
    next.deny.length !== current.deny.length ||
    next.ask.length !== current.ask.length ||
    next.allow.length !== current.allow.length
  if (!removed) return { removed: false, rules: current }
  return { removed: true, rules: savePermissionRules(next, env) }
}

/**
 * 按固定安全优先级评估 L0 声明式规则：deny > ask > allow。
 * 未命中任何规则时返回 undefined，交由外层默认策略决定。
 */
export function evaluatePermissionRules(
  rules: PermissionRules,
  execution: ToolExecution,
): PermissionEvaluation | undefined {
  const args = parseArgsObject(execution.arguments)

  for (const rule of rules.deny) {
    if (matchesRule(rule, execution, args, "deny")) {
      return { decision: "deny", rule }
    }
  }
  for (const rule of rules.ask) {
    if (matchesRule(rule, execution, args, "ask")) {
      return { decision: "ask", rule }
    }
  }
  for (const rule of rules.allow) {
    if (matchesRule(rule, execution, args, "allow")) {
      return { decision: "allow", rule }
    }
  }
  return undefined
}

/**
 * 为人工审批弹窗生成一条安全、窄范围的「总是允许」规则（供用户按 A 写入 settings.json）。
 * 若 bash 命令含链接符/管道/子命令替换/重定向，返回 undefined（不允许一键永久放行）。
 */
export function suggestAllowRule(toolName: string, rawArgs?: string): string | undefined {
  const name = toolName.trim().toLowerCase()
  if (!name) return undefined

  if (name === "bash") {
    const args = parseArgsObject(rawArgs)
    const command = typeof args.command === "string" ? args.command.trim() : ""
    if (!command || UNSAFE_SHELL_ALLOW_PATTERN.test(command)) return undefined
    const tokens = command.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return undefined
    const first = tokens[0]!
    // 禁止对包装/危险基础命令生成宽泛前缀（仍允许用户手动在 settings.json 精配）。
    if (["sh", "bash", "zsh", "eval", "exec", "sudo", "su", "rm", "dd", "chmod", "chown"].includes(first)) {
      return undefined
    }
    const subcommandTools = new Set(["git", "pnpm", "npm", "yarn", "npx", "cargo", "go", "docker", "kubectl", "python", "python3", "node"])
    if (subcommandTools.has(first) && tokens.length >= 2 && !tokens[1]!.startsWith("-")) {
      // 如 "pnpm run check" -> "bash:pnpm run check *", "git status --short" -> "bash:git status *"
      if ((first === "pnpm" || first === "npm" || first === "yarn") && tokens[1] === "run" && tokens[2] && !tokens[2].startsWith("-")) {
        return `bash:${first} run ${tokens[2]} *`
      }
      return `bash:${first} ${tokens[1]} *`
    }
    return `bash:${first} *`
  }

  if (name === "write" || name === "edit") {
    return name
  }
  return undefined
}

function matchesRule(
  rawRule: string,
  execution: ToolExecution,
  args: Record<string, unknown>,
  action: PermissionAction,
): boolean {
  const rule = normalizeRuleText(rawRule)
  if (!rule) return false

  const colonIdx = rule.indexOf(":")
  const toolPattern = (colonIdx < 0 ? rule : rule.slice(0, colonIdx)).trim().toLowerCase()
  const argPattern = colonIdx < 0 ? undefined : rule.slice(colonIdx + 1).trim()

  if (!globMatch(toolPattern, execution.name.toLowerCase())) {
    return false
  }

  if (argPattern === undefined || argPattern === "" || argPattern === "*") {
    // 对 bash 的宽泛 allow（如 "bash" / "bash:*"）允许用户显式配置，但如果是带前缀的 allow 需防复合命令绕过。
    return true
  }

  if (execution.name === "bash") {
    const command = typeof args.command === "string" ? args.command.trim() : ""
    if (!command) return false
    if (action === "allow") {
      // 复合命令 / 管道 / 重定向 / 命令替换绝不命中窄 allow 规则。
      if (UNSAFE_SHELL_ALLOW_PATTERN.test(command)) return false
      return matchShellCommand(argPattern, command)
    }
    // deny / ask 规则同时检查整条命令和按控制符拆分的每段子命令，防止 "echo hi && rm -rf /" 逃逸。
    if (matchShellCommand(argPattern, command)) return true
    for (const segment of splitShellSegments(command)) {
      if (matchShellCommand(argPattern, segment)) return true
    }
    return false
  }

  if (FILE_TOOLS.has(execution.name)) {
    const rawPath = typeof args.path === "string" ? args.path.trim() : ""
    if (!rawPath) return false
    const normalized = normalizeRelativePath(execution.cwd, rawPath)
    return globMatch(argPattern, normalized) || globMatch(argPattern, rawPath.replace(/\\/g, "/"))
  }

  return globMatch(argPattern, execution.arguments)
}

function matchShellCommand(pattern: string, command: string): boolean {
  if (globMatch(pattern, command)) return true
  // "git status *" 也匹配不带参数的裸命令 "git status"，但不误匹配 "git statusbar"。
  if (pattern.endsWith(" *")) {
    return globMatch(pattern.slice(0, -2), command)
  }
  return false
}

function splitShellSegments(command: string): string[] {
  return command
    .split(/&&|\|\||[;|\n\r]/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function normalizeRelativePath(cwd: string | undefined, rawPath: string): string {
  const slashPath = rawPath.replace(/\\/g, "/")
  if (!cwd) return slashPath.replace(/^\.\//, "")
  const abs = resolve(cwd, rawPath)
  const rel = relative(resolve(cwd), abs).replace(/\\/g, "/")
  return posix.normalize(rel).replace(/^\.\//, "")
}

/** 轻量 glob 匹配：支持 '*'（匹配任意字符，含路径）与 '?'（单个字符）。 */
function globMatch(pattern: string, text: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  const regexBody = escaped
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  return new RegExp(`^${regexBody}$`, "s").test(text)
}

function parseArgsObject(raw?: string): Record<string, unknown> {
  if (!raw?.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore malformed args
  }
  return {}
}

function normalizeRuleText(raw: string): string {
  return raw.trim()
}

function dedupeRules(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function readSettingsObject(file: string): Record<string, unknown> {
  const raw = readJsonSafeSync(file)
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  return {}
}

function extractApprovalMode(raw: unknown): ApprovalMode {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_APPROVAL_MODE
  const mode = (raw as Record<string, unknown>).approvalMode
  return typeof mode === "string" && isApprovalMode(mode) ? mode : DEFAULT_APPROVAL_MODE
}

function extractPermissionRules(raw: unknown): PermissionRules {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_RULES
  const perms = (raw as Record<string, unknown>).permissions
  if (!perms || typeof perms !== "object" || Array.isArray(perms)) return EMPTY_RULES
  const obj = perms as Record<string, unknown>
  const toStrings = (val: unknown) =>
    Array.isArray(val) ? dedupeRules(val.filter((item): item is string => typeof item === "string")) : []
  return Object.freeze({
    deny: toStrings(obj.deny),
    ask: toStrings(obj.ask),
    allow: toStrings(obj.allow),
  })
}
