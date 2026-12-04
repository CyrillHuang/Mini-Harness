import { open, stat } from "node:fs/promises"
import { resolve } from "node:path"
import type { ImageAttachment, Tool, ToolExecutionResult } from "../types.js"
import type { FileStateTracker } from "./file-tracker.js"

const DEFAULT_LIMIT = 500
const MAX_READ_BYTES = 64 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const BINARY_SAMPLE_BYTES = 8 * 1024

export function createReadTool(tracker?: FileStateTracker): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "read",
        description: "Read a UTF-8 text file with 1-based line numbers, or an image file (PNG/JPEG/WebP/GIF) for visual inspection.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path" },
            offset: { type: "integer", description: "1-based starting line number (default: 1)" },
            limit: { type: "integer", description: "Maximum number of lines to return (default: 500)" },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, signal, cwd) {
      const { path, offset, limit } = args as {
        path: string
        offset?: number
        limit?: number
      }
      signal?.throwIfAborted()

      const startLine = offset ?? 1
      const maxLines = limit ?? DEFAULT_LIMIT
      if (!Number.isSafeInteger(startLine) || startLine < 1) {
        throw new Error("offset must be a positive integer")
      }
      if (!Number.isSafeInteger(maxLines) || maxLines < 1) {
        throw new Error("limit must be a positive integer")
      }

      const filePath = resolve(cwd ?? process.cwd(), path)
      const info = await stat(filePath)
      if (!info.isFile()) {
        throw new Error(`Path is not a regular file: ${path}`)
      }

      const handle = await open(filePath, "r")
      try {
        // 先读取头部样本：识别主流图片格式返回多模态附件，其他含 NUL 字节的二进制文件则拒绝读取。
        const sampleLen = Math.min(info.size, BINARY_SAMPLE_BYTES)
        if (sampleLen > 0) {
          const sample = Buffer.alloc(sampleLen)
          await handle.read(sample, 0, sampleLen, 0)
          const imageMime = detectImageMimeType(sample)
          if (imageMime) {
            if (info.size > MAX_IMAGE_BYTES) {
              throw new Error(
                `Image file is too large to read directly: ${path} (${info.size} bytes, max ${MAX_IMAGE_BYTES} bytes)`,
              )
            }
            signal?.throwIfAborted()
            const rawBuf = await handle.readFile()
            const result: ToolExecutionResult = {
              text: `[Image read: ${path} (${imageMime}, ${info.size} bytes)]`,
              isError: false,
              images: [{ mimeType: imageMime, data: rawBuf.toString("base64") }],
            }
            return result
          }
          if (sample.includes(0)) {
            throw new Error(`Cannot read binary file as text: ${path} (${info.size} bytes)`)
          }
        }

        signal?.throwIfAborted()
        const raw = await handle.readFile({ encoding: "utf8" })
        tracker?.recordContent(filePath, raw)

        if (info.size === 0) {
          return "(empty file)"
        }

        const lines = raw.split(/\r?\n/)
        const startIdx = startLine - 1
        if (startIdx >= lines.length) {
          return `[File has ${lines.length} lines; offset ${startLine} is past end of file]`
        }

        const endIdx = Math.min(lines.length, startIdx + maxLines)
        const selected: string[] = []
        let bytes = 0
        let truncatedByBytes = false
        for (let i = startIdx; i < endIdx; i += 1) {
          const line = lines[i] ?? ""
          const lineBytes = Buffer.byteLength(line, "utf8") + 1
          if (selected.length > 0 && bytes + lineBytes > MAX_READ_BYTES) {
            truncatedByBytes = true
            break
          }
          selected.push(line)
          bytes += lineBytes
        }

        const shownEnd = startLine + selected.length - 1
        const lineNoWidth = Math.max(1, String(shownEnd).length)
        const body = selected
          .map((line, index) => `${String(startLine + index).padStart(lineNoWidth, " ")} | ${line}`)
          .join("\n")
        if (truncatedByBytes || endIdx < lines.length || startLine > 1) {
          const suffix = truncatedByBytes
            ? ` (truncated at ${MAX_READ_BYTES} bytes)`
            : ""
          return `${body}\n\n[Lines ${startLine}-${shownEnd} of ${lines.length}${suffix}]`
        }
        return body
      } finally {
        await handle.close()
      }
    },
  }
}

function detectImageMimeType(sample: Buffer): ImageAttachment["mimeType"] | undefined {
  if (
    sample.length >= 8 &&
    sample[0] === 0x89 &&
    sample[1] === 0x50 &&
    sample[2] === 0x4e &&
    sample[3] === 0x47 &&
    sample[4] === 0x0d &&
    sample[5] === 0x0a &&
    sample[6] === 0x1a &&
    sample[7] === 0x0a
  ) {
    return "image/png"
  }
  if (sample.length >= 3 && sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff) {
    return "image/jpeg"
  }
  if (
    sample.length >= 6 &&
    (sample.subarray(0, 6).toString("ascii") === "GIF87a" ||
      sample.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif"
  }
  if (
    sample.length >= 12 &&
    sample.subarray(0, 4).toString("ascii") === "RIFF" &&
    sample.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp"
  }
  return undefined
}
