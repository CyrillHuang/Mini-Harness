import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import type { PreStepDecision } from "../agent/service.js"
import { agentStateDir } from "../session/storage-path.js"
import { discoverSkills, formatSkillsSection } from "./skills.js"

const IGNORED_READ_ERRORS = new Set(["ENOENT", "EISDIR", "ENOTDIR", "EACCES"])

/**
 * 借鉴 Pi Agent 的极简透明理念：
 * - 简明定义运行身份与边界，不冗长堆砌、不冒充其他产品；
 * - 静态段落（身份 → 准则 → 用户追加）在前，动态段落（项目 AGENTS.md → 日期/工作目录）在后，
 *   保持 Prompt Cache 前缀稳定。
 */
export const DEFAULT_PREAMBLE = [
  "You are an expert coding assistant operating inside Mini-Harness, a terminal-native coding agent harness.",
  "You help users by exploring codebases, reading files, editing code, writing files, and running shell commands.",
].join(" ")

export const CORE_GUIDELINES: readonly string[] = [
  "Be concise and direct in your responses; match the user's language.",
  "Show file paths clearly when referencing or modifying files.",
  "Never fabricate file contents, command outputs, or test results—verify with tools.",
  "Before finishing, verify every requested file path, output format, edge case, and acceptance check on disk rather than assuming completion.",
  "When a command exits non-zero or a check fails, diagnose the root cause, fix it, and re-run verification instead of stopping early.",
  "Stay within the user's request and avoid unrelated refactors.",
]

export type SystemPromptPluginOptions = {
  /** 指定工作区路径；不提供时自动跟随当前 Session 的 cwd。 */
  workspacePath?: string
  /** 项目级指令文件名，默认 AGENTS.md。 */
  contextFileName?: string
  /** 覆盖用户状态目录（测试隔离用）。 */
  stateDir?: string
  /** 自定义时间源（测试跨午夜冻结行为用）。 */
  now?: () => Date
}

/** 按 Session 实例冻结首次同步时的本地日期，避免跨午夜 00:00 改动 System Prompt 击穿整条会话的 KV Cache。 */
const frozenSessionDates = new WeakMap<object, string>()

/**
 * 按 Pi 分段约定实时同步 System Prompt：
 *   0   deployment:persona    默认身份，或由 <stateDir>/SYSTEM.md 完整覆盖
 *   200 core:guidelines       基础行为准则 + 各已启用工具自动贡献的准则
 *   400 user:append           <stateDir>/APPEND_SYSTEM.md（可选追加）
 *   500 workspace:context     <cwd>/AGENTS.md（项目级上下文）
 *   900 runtime:environment   当前日期与工作目录（置尾以保护前缀缓存）
 */
export async function syncSystemPromptSections(
  ctx: Context,
  options: SystemPromptPluginOptions = {},
): Promise<void> {
  const stateDir = options.stateDir ?? agentStateDir()
  const contextFileName = options.contextFileName ?? "AGENTS.md"
  const currentSession = ctx.sessions.currentOrUndefined()
  const workspacePath = options.workspacePath ?? currentSession?.cwd
  const dateStr = resolveSessionDate(currentSession, options.now)

  const customPreamble = await readOptionalText(join(stateDir, "SYSTEM.md"))
  ctx.prompt.setSection("deployment:persona", 0, customPreamble || DEFAULT_PREAMBLE)

  const appendText = await readOptionalText(join(stateDir, "APPEND_SYSTEM.md"))
  ctx.prompt.setSection("user:append", 400, appendText || undefined)

  const skills = await discoverSkills({ workspacePath, stateDir })
  ctx.prompt.setSection("skills:available", 450, formatSkillsSection(skills))

  if (workspacePath) {
    const contextPath = resolve(workspacePath, contextFileName)
    const contextContent = await readOptionalText(contextPath)
    ctx.prompt.setSection(
      "workspace:context",
      500,
      contextContent
        ? `# Project Context\n\n## ${contextPath}\n\n${contextContent}`
        : undefined,
    )
    ctx.prompt.setSection(
      "runtime:environment",
      900,
      `Current date: ${dateStr}\nCurrent working directory: ${workspacePath}`,
    )
  } else {
    ctx.prompt.setSection("workspace:context", 500, undefined)
    ctx.prompt.setSection("runtime:environment", 900, `Current date: ${dateStr}`)
  }
}

export const systemPromptPlugin = {
  name: "system-prompt",
  inject: ["agent", "prompt", "sessions"],

  apply(ctx: Context, options: SystemPromptPluginOptions = {}) {
    ctx.effect(() => {
      ctx.prompt.setSection("deployment:persona", 0, DEFAULT_PREAMBLE)
      const disposeRules = CORE_GUIDELINES.map((rule, idx) =>
        ctx.prompt.guideline(rule, 10 + idx),
      )

      const disposePreStep = ctx.on("agent/pre-step", async (payload, next): Promise<PreStepDecision> => {
        const decision = await next()
        if (decision.kind === "reject" || payload.signal.aborted) {
          return decision
        }
        await syncSystemPromptSections(ctx, options)
        return decision
      })

      return () => {
        disposePreStep()
        for (const dispose of disposeRules.reverse()) dispose()
        ctx.prompt.setSection("deployment:persona", 0, undefined)
        ctx.prompt.setSection("user:append", 400, undefined)
        ctx.prompt.setSection("skills:available", 450, undefined)
        ctx.prompt.setSection("workspace:context", 500, undefined)
        ctx.prompt.setSection("runtime:environment", 900, undefined)
      }
    }, "system prompt assembly")
  },
}

async function readOptionalText(filePath: string): Promise<string> {
  try {
    return (await readFile(filePath, "utf8")).trim()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && IGNORED_READ_ERRORS.has(code)) return ""
    throw error
  }
}

function resolveSessionDate(session: object | undefined, now?: () => Date): string {
  if (!session) return formatLocalDate(now ? now() : new Date())
  const cached = frozenSessionDates.get(session)
  if (cached) return cached
  const dateStr = formatLocalDate(now ? now() : new Date())
  frozenSessionDates.set(session, dateStr)
  return dateStr
}

function formatLocalDate(now = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, "0")
  const day = String(now.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}
