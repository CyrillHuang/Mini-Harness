import { createLlmRequestError } from "./errors.js"

/** 读取 SSE 数据帧；返回值仍是协议层的 data 字符串。每次收到原始字节块时调用 onActivity 重置空闲超时。 */
export async function* parseSse(
  body: ReadableStream<Uint8Array> | null,
  onActivity?: () => void,
): AsyncGenerator<string> {
  if (!body) {
    throw createLlmRequestError({
      message: "LLM response has no body",
      code: "NETWORK",
    })
  }

  const reader = body.getReader()
  let streamExhausted = false
  try {
    const decoder = new TextDecoder()
    let buffer = ""
    let dataLines: string[] = []
    let done = false

    const emitFrame = async function* (): AsyncGenerator<string> {
      if (dataLines.length === 0) return
      const data = dataLines.join("\n")
      dataLines = []
      if (data === "[DONE]") {
        done = true
        return
      }
      yield data
    }

    const consumeLine = async function* (line: string): AsyncGenerator<string> {
      if (line === "") {
        yield* emitFrame()
        return
      }
      if (line.startsWith(":")) return
      if (line.startsWith("data:")) {
        // 按 WHATWG SSE 规范仅去除紧跟在冒号后的单个可选空格。
        const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5)
        dataLines.push(value)
      }
    }

    while (!done) {
      const chunk = await reader.read()
      if (chunk.done) streamExhausted = true
      else onActivity?.()
      buffer += decoder.decode(chunk.value ?? new Uint8Array(), {
        stream: !chunk.done,
      })

      let newline = buffer.indexOf("\n")
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "")
        buffer = buffer.slice(newline + 1)
        yield* consumeLine(line)
        if (done) break
        newline = buffer.indexOf("\n")
      }

      if (chunk.done) break
    }

    if (!done) {
      buffer += decoder.decode()
      if (buffer.length > 0) {
        yield* consumeLine(buffer.replace(/\r$/, ""))
      }
      if (dataLines.length > 0 && !done) {
        yield* emitFrame()
      }
    }

    if (!done) {
      throw createLlmRequestError({
        message: "LLM SSE stream closed before [DONE]",
        code: "NETWORK",
      })
    }
  } finally {
    if (!streamExhausted) {
      await reader.cancel().catch(() => undefined)
    }
    reader.releaseLock()
  }
}
