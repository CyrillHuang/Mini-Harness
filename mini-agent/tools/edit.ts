import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { writeFileAtomic } from "../core/fs-atomic.js"
import type { Tool } from "../types.js"

export function createEditTool(): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "edit",
        description: "Replace exact text in a UTF-8 file. Set replaceAll=true to replace all occurrences.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path" },
            oldText: { type: "string", description: "Exact non-empty text to replace" },
            newText: { type: "string", description: "Replacement text" },
            replaceAll: { type: "boolean", description: "Replace all matches instead of requiring a single match" },
          },
          required: ["path", "oldText", "newText"],
          additionalProperties: false,
        },
      },
    },
    async execute(args, signal, cwd) {
      const { path, oldText, newText, replaceAll } = args as {
        path: string
        oldText: string
        newText: string
        replaceAll?: boolean
      }
      signal?.throwIfAborted()

      if (oldText.length === 0) {
        throw new Error("edit oldText must not be empty")
      }
      if (oldText === newText) {
        throw new Error("edit oldText and newText are identical")
      }

      const filePath = resolve(cwd ?? process.cwd(), path)
      const content = await readFile(filePath, "utf8")
      const occurrences = countOccurrences(content, oldText)
      if (occurrences === 0) {
        throw new Error("edit found 0 matches for oldText")
      }
      if (!replaceAll && occurrences !== 1) {
        throw new Error(`edit expected exactly one match, found ${occurrences} (set replaceAll=true to replace all)`)
      }

      // 使用回调 () => newText 防止 $& / $$ / $' 等替换模式破坏代码内容。
      const updated = replaceAll
        ? content.replaceAll(oldText, () => newText)
        : content.replace(oldText, () => newText)
      await writeFileAtomic(filePath, updated)
      return replaceAll ? `ok (${occurrences} replacements)` : "ok"
    },
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let position = 0
  while (true) {
    const found = haystack.indexOf(needle, position)
    if (found < 0) return count
    count += 1
    position = found + needle.length
  }
}
