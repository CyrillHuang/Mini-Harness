import { execFile, spawn } from "node:child_process"
import { opendir, readFile, stat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { promisify } from "node:util"
import type { Tool } from "../types.js"

const execFileAsync = promisify(execFile)

const ALWAYS_IGNORED_DIRS = new Set([".git", "node_modules", ".pnpm-store"])
const FALLBACK_IGNORED_DIRS = new Set([...ALWAYS_IGNORED_DIRS, "dist", "coverage"])
const MAX_LIST_ENTRIES = 200
const MAX_GLOB_MATCHES = 200
const MAX_GREP_MATCHES = 100
const MAX_GREP_FILE_BYTES = 512 * 1024

export type ExploreToolOptions = {
  /** 指定 ripgrep 可执行文件路径，或传 false 强制走纯 JS + .gitignore 路径（供测试使用）。 */
  ripgrepBin?: string | false
}

const rgProbeCache = new Map<string, Promise<boolean>>()

function isRipgrepAvailable(bin: string): Promise<boolean> {
  let cached = rgProbeCache.get(bin)
  if (!cached) {
    cached = execFileAsync(bin, ["--version"], { timeout: 2000 })
      .then(() => true)
      .catch(() => false)
    rgProbeCache.set(bin, cached)
  }
  return cached
}

export function createListTool(): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "list",
        description: "List files and subdirectories in a workspace directory.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory path relative to workspace (default: '.')" },
          },
          additionalProperties: false,
        },
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, signal, cwd) {
      const { path } = args as { path?: string }
      signal?.throwIfAborted()

      const targetDir = resolve(cwd ?? process.cwd(), path ?? ".")
      const dir = await opendir(targetDir)
      const entries: string[] = []
      let truncated = false
      try {
        for await (const dirent of dir) {
          signal?.throwIfAborted()
          if (entries.length >= MAX_LIST_ENTRIES) {
            truncated = true
            break
          }
          entries.push(dirent.isDirectory() ? `${dirent.name}/` : dirent.name)
        }
      } finally {
        await dir.close().catch(() => undefined)
      }

      entries.sort()
      if (entries.length === 0) return "(empty directory)"
      return truncated
        ? `${entries.join("\n")}\n\n[Truncated at ${MAX_LIST_ENTRIES} entries]`
        : entries.join("\n")
    },
  }
}

export function createGlobTool(options: ExploreToolOptions = {}): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "glob",
        description: "Find files in the workspace matching a glob pattern (e.g. '**/*.ts', 'src/*.json'), respecting .gitignore.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Glob pattern to match relative paths" },
            path: { type: "string", description: "Optional base directory relative to workspace (default: '.')" },
          },
          required: ["pattern"],
          additionalProperties: false,
        },
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, signal, cwd) {
      const { pattern, path } = args as { pattern: string; path?: string }
      signal?.throwIfAborted()
      if (!pattern.trim()) throw new Error("glob pattern must not be empty")

      const rootDir = resolve(cwd ?? process.cwd())
      const baseDir = resolve(rootDir, path ?? ".")
      const matcher = compileGlob(pattern)

      const rgBin = options.ripgrepBin === false ? undefined : (options.ripgrepBin ?? "rg")
      if (rgBin && await isRipgrepAvailable(rgBin)) {
        const rgResult = await runRipgrepGlob(rgBin, rootDir, baseDir, matcher, signal)
        if (rgResult) {
          return formatListResult(rgResult.matches, rgResult.truncated, MAX_GLOB_MATCHES, "No matching files found.", "matches")
        }
      }

      const matches: string[] = []
      let truncated = false
      await walkFiles(rootDir, baseDir, signal, async (fullPath) => {
        if (matches.length >= MAX_GLOB_MATCHES) {
          truncated = true
          return false
        }
        const rel = toPosixPath(relative(baseDir, fullPath))
        if (matcher.test(rel)) {
          matches.push(rel)
        }
        return true
      })

      return formatListResult(matches, truncated, MAX_GLOB_MATCHES, "No matching files found.", "matches")
    },
  }
}

export function createGrepTool(options: ExploreToolOptions = {}): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "grep",
        description: "Search for a regex or literal text pattern across text files in the workspace, respecting .gitignore.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Regular expression pattern to search for" },
            path: { type: "string", description: "Optional directory or file path relative to workspace (default: '.')" },
            include: { type: "string", description: "Optional file glob filter (e.g. '*.ts')" },
          },
          required: ["pattern"],
          additionalProperties: false,
        },
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, signal, cwd) {
      const { pattern, path, include } = args as {
        pattern: string
        path?: string
        include?: string
      }
      signal?.throwIfAborted()
      if (!pattern) throw new Error("grep pattern must not be empty")

      let regex: RegExp
      try {
        regex = new RegExp(pattern)
      } catch (error) {
        throw new Error(`Invalid grep regex: ${String(error)}`)
      }

      const rootDir = resolve(cwd ?? process.cwd())
      const target = resolve(rootDir, path ?? ".")
      const info = await stat(target)

      const rgBin = options.ripgrepBin === false ? undefined : (options.ripgrepBin ?? "rg")
      if (rgBin && await isRipgrepAvailable(rgBin)) {
        const rgResult = await runRipgrepGrep(rgBin, rootDir, target, pattern, include, signal)
        if (rgResult) {
          return formatGrepResult(rgResult.matches, rgResult.truncated)
        }
      }

      const includeMatcher = include ? compileGlob(include) : undefined
      const matches: string[] = []
      let truncated = false

      const searchFile = async (filePath: string): Promise<boolean> => {
        signal?.throwIfAborted()
        const rel = toPosixPath(relative(rootDir, filePath))
        if (includeMatcher && !includeMatcher.test(rel) && !includeMatcher.test(filePath.split(/[/\\]/).at(-1) ?? "")) {
          return true
        }
        const fileInfo = await stat(filePath).catch(() => undefined)
        if (!fileInfo || !fileInfo.isFile() || fileInfo.size > MAX_GREP_FILE_BYTES) {
          return true
        }
        const buffer = await readFile(filePath).catch(() => undefined)
        if (!buffer || buffer.subarray(0, 4096).includes(0)) return true

        const lines = buffer.toString("utf8").split(/\r?\n/)
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? ""
          if (regex.test(line)) {
            matches.push(`${rel}:${i + 1}: ${line.slice(0, 300)}`)
            if (matches.length >= MAX_GREP_MATCHES) {
              truncated = true
              return false
            }
          }
        }
        return true
      }

      if (info.isFile()) {
        await searchFile(target)
      } else {
        await walkFiles(rootDir, target, signal, searchFile)
      }

      return formatGrepResult(matches, truncated)
    },
  }
}

function formatListResult(
  matches: string[],
  truncated: boolean,
  limit: number,
  emptyText: string,
  unit: string,
): string {
  matches.sort()
  if (matches.length === 0) return emptyText
  return truncated
    ? `${matches.join("\n")}\n\n[Truncated at ${limit} ${unit}]`
    : matches.join("\n")
}

function formatGrepResult(matches: string[], truncated: boolean): string {
  if (matches.length === 0) return "No matches found."
  return truncated
    ? `${matches.join("\n")}\n\n[Truncated at ${MAX_GREP_MATCHES} matches]`
    : matches.join("\n")
}

async function runRipgrepGlob(
  rgBin: string,
  rootDir: string,
  baseDir: string,
  matcher: RegExp,
  signal: AbortSignal | undefined,
): Promise<{ matches: string[]; truncated: boolean } | undefined> {
  const targetArg = relativeToOrDot(rootDir, baseDir)
  const rgArgs = [
    "--files",
    "--no-require-git",
    "--color=never",
    "--glob", "!.git/**",
    "--glob", "!node_modules/**",
    "--glob", "!.pnpm-store/**",
    "--",
    targetArg,
  ]

  const matches: string[] = []
  let truncated = false
  const ok = await streamRipgrepLines(rgBin, rgArgs, rootDir, signal, (rawLine) => {
    const absPath = resolve(rootDir, rawLine)
    const rel = toPosixPath(relative(baseDir, absPath))
    if (!rel || rel.startsWith("..")) return true
    if (matcher.test(rel)) {
      if (matches.length >= MAX_GLOB_MATCHES) {
        truncated = true
        return false
      }
      matches.push(rel)
    }
    return true
  })
  return ok ? { matches, truncated } : undefined
}

async function runRipgrepGrep(
  rgBin: string,
  rootDir: string,
  target: string,
  pattern: string,
  include: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ matches: string[]; truncated: boolean } | undefined> {
  const targetArg = relativeToOrDot(rootDir, target)
  const rgArgs = [
    "--no-heading",
    "--line-number",
    "--with-filename",
    "--color=never",
    "--no-require-git",
    "--max-filesize", String(MAX_GREP_FILE_BYTES),
    "--glob", "!.git/**",
    "--glob", "!node_modules/**",
    "--glob", "!.pnpm-store/**",
  ]
  if (include) {
    rgArgs.push("--glob", include)
  }
  rgArgs.push("--", pattern, targetArg)

  const matches: string[] = []
  let truncated = false
  const ok = await streamRipgrepLines(rgBin, rgArgs, rootDir, signal, (rawLine) => {
    const parsed = parseRipgrepMatchLine(rawLine)
    if (!parsed) return true
    if (matches.length >= MAX_GREP_MATCHES) {
      truncated = true
      return false
    }
    const rel = toPosixPath(relative(rootDir, resolve(rootDir, parsed.file)))
    matches.push(`${rel}:${parsed.lineNo}: ${parsed.content.slice(0, 300)}`)
    return true
  })
  return ok ? { matches, truncated } : undefined
}

function parseRipgrepMatchLine(
  line: string,
): { file: string; lineNo: string; content: string } | undefined {
  const match = /^(.*?):(\d+):(.*)$/.exec(line)
  if (!match) return undefined
  return { file: match[1]!, lineNo: match[2]!, content: match[3]! }
}

/** 按行流式消费 rg 输出；命中上限或中止时立即终止子进程，异常退出码返回 false 交由 JS 回退。 */
function streamRipgrepLines(
  rgBin: string,
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
  onLine: (line: string) => boolean,
): Promise<boolean> {
  signal?.throwIfAborted()
  return new Promise<boolean>((resolvePromise, rejectPromise) => {
    const child = spawn(rgBin, args, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
    let settled = false
    let stoppedEarly = false
    let buffer = ""

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort)
    }
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(ok)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      child.kill("SIGTERM")
      rejectPromise(signal?.reason ?? new Error("aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      if (settled || stoppedEarly) return
      buffer += chunk
      let newlineIdx = buffer.indexOf("\n")
      while (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, "")
        buffer = buffer.slice(newlineIdx + 1)
        if (line.length > 0 && !onLine(line)) {
          stoppedEarly = true
          child.kill("SIGTERM")
          return
        }
        newlineIdx = buffer.indexOf("\n")
      }
    })

    child.on("error", () => finish(false))
    child.on("close", (code) => {
      if (settled) return
      if (!stoppedEarly) {
        const tail = buffer.replace(/\r$/, "")
        if (tail.length > 0) onLine(tail)
      }
      // rg 退出码：0=有命中，1=无命中，stoppedEarly=达到上限主动结束；其他退出码回退 JS 实现。
      finish(stoppedEarly || code === 0 || code === 1)
    })
  })
}

// ---------------------------------------------------------------------------
// 轻量 .gitignore 规则解析与纯 JS 递归遍历（无 rg 时的默认执行路径）
// ---------------------------------------------------------------------------

type GitignoreRule = Readonly<{
  baseDir: string
  negated: boolean
  dirOnly: boolean
  anchored: boolean
  regex: RegExp
}>

/** 解析单个 .gitignore 文件，支持注释、空行、目录后缀 /、锚定路径 /、通配符与 ! 取反。 */
export function parseGitignoreContent(content: string, baseDir: string): GitignoreRule[] {
  const rules: GitignoreRule[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmedRight = rawLine.replace(/(?<!\\)\s+$/, "")
    if (!trimmedRight || trimmedRight.startsWith("#")) continue

    let pattern = trimmedRight
    let negated = false
    if (pattern.startsWith("!")) {
      negated = true
      pattern = pattern.slice(1)
    } else if (pattern.startsWith("\\#") || pattern.startsWith("\\!")) {
      pattern = pattern.slice(1)
    }
    if (!pattern) continue

    let dirOnly = false
    if (pattern.endsWith("/")) {
      dirOnly = true
      pattern = pattern.slice(0, -1)
    }
    if (!pattern) continue

    const anchored = pattern.includes("/")
    if (pattern.startsWith("/")) {
      pattern = pattern.slice(1)
    }
    if (!pattern) continue

    rules.push({
      baseDir,
      negated,
      dirOnly,
      anchored,
      regex: compileGlob(pattern),
    })
  }
  return rules
}

async function loadGitignoreRules(dirPath: string): Promise<GitignoreRule[]> {
  try {
    const content = await readFile(join(dirPath, ".gitignore"), "utf8")
    return parseGitignoreContent(content, dirPath)
  } catch {
    return []
  }
}

function isIgnoredByRules(
  fullPath: string,
  name: string,
  isDir: boolean,
  rules: readonly GitignoreRule[],
): boolean {
  let ignored = false
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue
    const relFromBase = toPosixPath(relative(rule.baseDir, fullPath))
    if (!relFromBase || relFromBase.startsWith("..")) continue

    const matched = rule.anchored
      ? rule.regex.test(relFromBase)
      : rule.regex.test(name) || rule.regex.test(relFromBase)

    if (matched) {
      ignored = !rule.negated
    }
  }
  return ignored
}

async function collectAncestorRules(rootDir: string, startDir: string): Promise<GitignoreRule[]> {
  const rel = relative(rootDir, startDir)
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return loadGitignoreRules(startDir)
  }
  const chain: string[] = [rootDir]
  if (rel) {
    let cursor = rootDir
    for (const part of toPosixPath(rel).split("/")) {
      if (!part) continue
      cursor = join(cursor, part)
      chain.push(cursor)
    }
  }
  const rules: GitignoreRule[] = []
  for (const dir of chain) {
    rules.push(...await loadGitignoreRules(dir))
  }
  return rules
}

async function walkFiles(
  rootDir: string,
  startDir: string,
  signal: AbortSignal | undefined,
  visit: (filePath: string) => Promise<boolean>,
): Promise<boolean> {
  const initialRules = await collectAncestorRules(rootDir, startDir)
  return walkDir(startDir, initialRules, signal, visit)
}

async function walkDir(
  dirPath: string,
  inheritedRules: readonly GitignoreRule[],
  signal: AbortSignal | undefined,
  visit: (filePath: string) => Promise<boolean>,
): Promise<boolean> {
  signal?.throwIfAborted()
  let dir
  try {
    dir = await opendir(dirPath)
  } catch {
    return true
  }

  const hasCustomRules = inheritedRules.length > 0
  try {
    for await (const dirent of dir) {
      signal?.throwIfAborted()
      const entryPath = join(dirPath, dirent.name)

      if (dirent.isDirectory()) {
        if (ALWAYS_IGNORED_DIRS.has(dirent.name)) continue
        if (!hasCustomRules && FALLBACK_IGNORED_DIRS.has(dirent.name)) continue
        if (isIgnoredByRules(entryPath, dirent.name, true, inheritedRules)) continue

        const childGitignore = await loadGitignoreRules(entryPath)
        const nextRules = childGitignore.length > 0
          ? [...inheritedRules, ...childGitignore]
          : inheritedRules
        const keepGoing = await walkDir(entryPath, nextRules, signal, visit)
        if (!keepGoing) return false
      } else if (dirent.isFile()) {
        if (isIgnoredByRules(entryPath, dirent.name, false, inheritedRules)) continue
        const keepGoing = await visit(entryPath)
        if (!keepGoing) return false
      }
    }
    return true
  } finally {
    await dir.close().catch(() => undefined)
  }
}

function relativeToOrDot(rootDir: string, target: string): string {
  const rel = toPosixPath(relative(rootDir, target))
  if (!rel || rel === ".") return "."
  if (rel.startsWith("..") || isAbsolute(rel)) return target
  return rel
}

function toPosixPath(pathText: string): string {
  return pathText.replace(/\\/g, "/")
}

function compileGlob(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "")
  let out = "^"
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          out += "(?:.*/)?"
          i += 2
        } else {
          out += ".*"
          i += 1
        }
      } else {
        out += "[^/]*"
      }
    } else if (ch === "?") {
      out += "[^/]"
    } else if (ch && ".+^${}()|[]\\".includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch ?? ""
    }
  }
  out += "$"
  return new RegExp(out)
}
