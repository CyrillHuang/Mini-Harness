import { opendir, readFile, stat } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import type { Tool } from "../types.js"

const IGNORED_DIRS = new Set([".git", "node_modules", ".pnpm-store", "dist", "coverage"])
const MAX_LIST_ENTRIES = 200
const MAX_GLOB_MATCHES = 200
const MAX_GREP_MATCHES = 100
const MAX_GREP_FILE_BYTES = 512 * 1024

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

export function createGlobTool(): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "glob",
        description: "Find files in the workspace matching a glob pattern (e.g. '**/*.ts', 'src/*.json').",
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

      const baseDir = resolve(cwd ?? process.cwd(), path ?? ".")
      const matcher = compileGlob(pattern)
      const matches: string[] = []
      let truncated = false

      await walkFiles(baseDir, signal, async (fullPath) => {
        if (matches.length >= MAX_GLOB_MATCHES) {
          truncated = true
          return false
        }
        const rel = relative(baseDir, fullPath).replace(/\\/g, "/")
        if (matcher.test(rel)) {
          matches.push(rel)
        }
        return true
      })

      matches.sort()
      if (matches.length === 0) return "No matching files found."
      return truncated
        ? `${matches.join("\n")}\n\n[Truncated at ${MAX_GLOB_MATCHES} matches]`
        : matches.join("\n")
    },
  }
}

export function createGrepTool(): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "grep",
        description: "Search for a regex or literal text pattern across text files in the workspace.",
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

      const includeMatcher = include ? compileGlob(include) : undefined
      const rootDir = cwd ?? process.cwd()
      const target = resolve(rootDir, path ?? ".")
      const info = await stat(target)
      const matches: string[] = []
      let truncated = false

      const searchFile = async (filePath: string): Promise<boolean> => {
        signal?.throwIfAborted()
        const rel = relative(rootDir, filePath).replace(/\\/g, "/")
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
        await walkFiles(target, signal, searchFile)
      }

      if (matches.length === 0) return "No matches found."
      return truncated
        ? `${matches.join("\n")}\n\n[Truncated at ${MAX_GREP_MATCHES} matches]`
        : matches.join("\n")
    },
  }
}

async function walkFiles(
  dirPath: string,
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
  try {
    for await (const dirent of dir) {
      signal?.throwIfAborted()
      if (dirent.isDirectory()) {
        if (IGNORED_DIRS.has(dirent.name)) continue
        const keepGoing = await walkFiles(join(dirPath, dirent.name), signal, visit)
        if (!keepGoing) return false
      } else if (dirent.isFile()) {
        const keepGoing = await visit(join(dirPath, dirent.name))
        if (!keepGoing) return false
      }
    }
    return true
  } finally {
    await dir.close().catch(() => undefined)
  }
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
