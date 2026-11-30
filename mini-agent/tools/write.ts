import { resolve } from "node:path"
import { writeFileAtomic } from "../core/fs-atomic.js"
import type { Tool } from "../types.js"

export function createWriteTool(): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "write",
        description: "Write UTF-8 text to a file (creating parent directories automatically).",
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
      await writeFileAtomic(filePath, content)
      return "ok"
    },
  }
}
