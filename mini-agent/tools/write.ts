import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { writeFileAtomic } from "../core/fs-atomic.js"
import type { Tool } from "../types.js"
import { buildUnifiedDiff, formatFileMutationResult } from "./diff.js"
import type { FileStateTracker } from "./file-tracker.js"

export function createWriteTool(tracker?: FileStateTracker): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "write",
        description: "Write UTF-8 text to a file (creating parent directories automatically). Existing files must be read first.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path" },
            content: { type: "string", description: "Text to write" },
          },
          required: ["path", "content"],
          additionalProperties: false,
        },
      },
    },
    async execute(args, signal, cwd) {
      const { path, content } = args as { path: string; content: string }
      signal?.throwIfAborted()
      const filePath = resolve(cwd ?? process.cwd(), path)

      let previousContent: string | undefined
      try {
        previousContent = await readFile(filePath, "utf8")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }

      if (previousContent !== undefined && tracker) {
        const guardError = tracker.validateBeforeModify(filePath, path, previousContent)
        if (guardError) throw new Error(guardError)
      }

      await writeFileAtomic(filePath, content)
      tracker?.recordContent(filePath, content)

      const diff = buildUnifiedDiff(path, previousContent, content)
      return formatFileMutationResult(
        previousContent === undefined ? "Created" : "Updated",
        path,
        diff,
      )
    },
  }
}
