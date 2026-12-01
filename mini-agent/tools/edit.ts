import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { writeFileAtomic } from "../core/fs-atomic.js"
import type { Tool } from "../types.js"
import {
  applyEditsToText,
  buildUnifiedDiff,
  formatFileMutationResult,
  parseEditOperations,
} from "./diff.js"
import type { FileStateTracker } from "./file-tracker.js"

export function createEditTool(tracker?: FileStateTracker): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "edit",
        description:
          "Replace exact text in an existing UTF-8 file (must read file first). " +
          "Pass { path, oldText, newText } for a single change or { path, edits: [{ oldText, newText }] } for multiple surgical changes.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path" },
            oldText: { type: "string", description: "Exact non-empty text to replace (single-edit mode)" },
            newText: { type: "string", description: "Replacement text (single-edit mode)" },
            replaceAll: { type: "boolean", description: "Replace all matches instead of requiring a single match" },
            edits: {
              type: "array",
              description: "Ordered list of { oldText, newText, replaceAll? } operations applied atomically",
              items: {
                type: "object",
                properties: {
                  oldText: { type: "string" },
                  newText: { type: "string" },
                  replaceAll: { type: "boolean" },
                },
                required: ["oldText", "newText"],
                additionalProperties: false,
              },
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
    async execute(args, signal, cwd) {
      const parsedOps = parseEditOperations((args ?? {}) as Record<string, unknown>)
      if (!parsedOps.ok) throw new Error(parsedOps.error)

      const { path } = args as { path: string }
      signal?.throwIfAborted()

      const filePath = resolve(cwd ?? process.cwd(), path)
      let content: string
      try {
        content = await readFile(filePath, "utf8")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`File not found: ${path}`)
        }
        throw error
      }

      if (tracker) {
        const guardError = tracker.validateBeforeModify(filePath, path, content)
        if (guardError) throw new Error(guardError)
      }

      const applied = applyEditsToText(content, parsedOps.operations)
      if (!applied.ok) throw new Error(applied.error)

      await writeFileAtomic(filePath, applied.updated)
      tracker?.recordContent(filePath, applied.updated)

      const diff = buildUnifiedDiff(path, content, applied.updated)
      return formatFileMutationResult("Edited", path, diff)
    },
  }
}
