import { readdir, readFile } from "node:fs/promises"
import { basename, delimiter, dirname, join, resolve } from "node:path"

const IGNORED_FS_ERRORS = new Set(["ENOENT", "EISDIR", "ENOTDIR", "EACCES"])
const MAX_DESCRIPTION_CHARS = 240

export type SkillSummary = Readonly<{
  name: string
  description: string
  path: string
}>

export type DiscoverSkillsOptions = {
  workspacePath?: string
  stateDir: string
  extraDirs?: readonly string[]
}

/**
 * 渐进式发现 SKILL.md（只加载 name + description + 路径索引，按需由模型用 read 读取正文）。
 * 优先级由低到高：用户级 <stateDir>/skills → 工作区 .agents/skills → .mini-agent/skills → 显式 extraDirs / MINI_AGENT_SKILLS_DIRS。
 */
export async function discoverSkills(
  options: DiscoverSkillsOptions,
): Promise<SkillSummary[]> {
  const roots: string[] = [join(options.stateDir, "skills")]
  if (options.workspacePath) {
    roots.push(
      resolve(options.workspacePath, ".agents", "skills"),
      resolve(options.workspacePath, ".mini-agent", "skills"),
    )
  }
  const envDirs = (process.env.MINI_AGENT_SKILLS_DIRS ?? "")
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)
  for (const dir of [...(options.extraDirs ?? []), ...envDirs]) {
    roots.push(resolve(dir))
  }

  const byName = new Map<string, SkillSummary>()
  for (const root of roots) {
    const files = await collectSkillFiles(root)
    for (const filePath of files) {
      const content = await readOptionalFile(filePath)
      if (!content) continue
      const summary = parseSkillSummary(filePath, content)
      byName.set(summary.name.toLowerCase(), summary)
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function formatSkillsSection(skills: readonly SkillSummary[]): string | undefined {
  if (skills.length === 0) return undefined
  const lines = [
    "# Available Skills",
    "",
    "When a task matches one of the skills below, read its `SKILL.md` file with the `read` tool before proceeding.",
    "",
    ...skills.map((skill) => `- **${skill.name}** (\`${skill.path}\`): ${skill.description}`),
  ]
  return lines.join("\n")
}

async function collectSkillFiles(rootDir: string): Promise<string[]> {
  const found: string[] = []
  const direct = join(rootDir, "SKILL.md")
  if (await readOptionalFile(direct)) {
    found.push(direct)
  }

  let entries
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && IGNORED_FS_ERRORS.has(code)) return found
    throw error
  }

  const subdirs = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))

  for (const name of subdirs) {
    found.push(join(rootDir, name, "SKILL.md"))
  }
  return found
}

export function parseSkillSummary(filePath: string, rawContent: string): SkillSummary {
  const normalized = rawContent.replace(/\r\n/g, "\n")
  let name = ""
  let description = ""
  let body = normalized

  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)
  if (fmMatch) {
    const fmLines = fmMatch[1]!.split("\n")
    body = normalized.slice(fmMatch[0].length)
    for (let i = 0; i < fmLines.length; i += 1) {
      const line = fmLines[i]!
      const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
      if (!match) continue
      const key = match[1]!.toLowerCase()
      const rawVal = match[2]!.trim()
      if (key !== "name" && key !== "description") continue

      let value = ""
      if (rawVal === "|" || rawVal === ">" || rawVal === "|-" || rawVal === ">-") {
        const blockLines: string[] = []
        while (i + 1 < fmLines.length && (/^\s+/.test(fmLines[i + 1]!) || fmLines[i + 1]!.trim() === "")) {
          i += 1
          const trimmed = fmLines[i]!.trim()
          if (trimmed) blockLines.push(trimmed)
        }
        value = blockLines.join(" ")
      } else {
        value = unquoteYamlScalar(rawVal)
      }

      if (key === "name" && value) name = value
      if (key === "description" && value) description = value
    }
  }

  if (!name) {
    name = basename(dirname(filePath)) || "skill"
  }
  if (!description) {
    const fallbackLine = body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("#"))
    description = fallbackLine ?? `Skill instructions in ${basename(filePath)}`
  }

  const compactDesc = description.replace(/\s+/g, " ").trim()
  return Object.freeze({
    name,
    description:
      compactDesc.length > MAX_DESCRIPTION_CHARS
        ? `${compactDesc.slice(0, MAX_DESCRIPTION_CHARS - 3)}...`
        : compactDesc,
    path: filePath,
  })
}

function unquoteYamlScalar(value: string): string {
  if (
    (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1).trim()
  }
  return value
}

async function readOptionalFile(filePath: string): Promise<string> {
  try {
    return (await readFile(filePath, "utf8")).trim()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && IGNORED_FS_ERRORS.has(code)) return ""
    throw error
  }
}
