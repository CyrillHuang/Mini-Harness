import { spawn, type ChildProcess } from "node:child_process"
import { errorMessage } from "../core/utils.js"
import type { ImageAttachment, ToolExecutionResult } from "../types.js"

const MCP_PROTOCOL_VERSION = "2025-03-26"
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000
const DEFAULT_CALL_TIMEOUT_MS = 120_000
const MAX_LIST_PAGES = 50
const SUPPORTED_IMAGE_MIMES = new Set<ImageAttachment["mimeType"]>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

export type McpServerConfig =
  | Readonly<{
      transport: "stdio"
      command: string
      args?: readonly string[]
      env?: Readonly<Record<string, string>>
      cwd?: string
    }>
  | Readonly<{
      transport: "sse" | "http" | "streamable-http"
      url: string
      headers?: Readonly<Record<string, string>>
    }>

export type McpToolInfo = Readonly<{
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}>

export type McpClient = {
  connect(signal?: AbortSignal): Promise<void>
  listTools(signal?: AbortSignal): Promise<McpToolInfo[]>
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecutionResult>
  close(): Promise<void>
}

type JsonRpcRequest = {
  jsonrpc: "2.0"
  id: number
  method: string
  params?: Record<string, unknown>
}

type JsonRpcNotification = {
  jsonrpc: "2.0"
  method: string
  params?: Record<string, unknown>
}

type JsonRpcResponse = {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

type RpcTransport = {
  start(signal?: AbortSignal): Promise<void>
  request(req: JsonRpcRequest, signal?: AbortSignal): Promise<unknown>
  notify(note: JsonRpcNotification, signal?: AbortSignal): Promise<void>
  close(): Promise<void>
}

/** 创建轻量零依赖 MCP 客户端（支持 stdio / Legacy SSE / Streamable-HTTP）。 */
export function createMcpClient(
  config: McpServerConfig,
  options: { connectTimeoutMs?: number; callTimeoutMs?: number } = {},
): McpClient {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS

  const transport: RpcTransport =
    config.transport === "stdio"
      ? createStdioTransport(config)
      : config.transport === "sse"
        ? createSseTransport(config, connectTimeoutMs)
        : createStreamableHttpTransport(config)

  let nextId = 1
  let connected = false
  let closed = false

  const rpc = async (
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (closed) throw new Error("MCP client is closed")
    const id = nextId
    nextId += 1
    const effectiveSignal = combineWithTimeout(signal, timeoutMs)
    return transport.request({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }, effectiveSignal)
  }

  return {
    async connect(signal?: AbortSignal): Promise<void> {
      if (connected) return
      const effectiveSignal = combineWithTimeout(signal, connectTimeoutMs)
      await transport.start(effectiveSignal)
      await rpc(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "mini-harness", version: "0.1.0" },
        },
        connectTimeoutMs,
        signal,
      )
      await transport.notify(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        combineWithTimeout(signal, 5_000),
      ).catch(() => undefined)
      connected = true
    },

    async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
      if (!connected) await this.connect(signal)
      const tools: McpToolInfo[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const res = (await rpc(
          "tools/list",
          cursor ? { cursor } : {},
          connectTimeoutMs,
          signal,
        )) as { tools?: unknown[]; nextCursor?: unknown } | undefined
        if (Array.isArray(res?.tools)) {
          for (const raw of res.tools) {
            const parsed = parseToolInfo(raw)
            if (parsed) tools.push(parsed)
          }
        }
        if (typeof res?.nextCursor === "string" && res.nextCursor.length > 0) {
          cursor = res.nextCursor
        } else {
          break
        }
      }
      return tools
    },

    async callTool(
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<ToolExecutionResult> {
      if (!connected) await this.connect(signal)
      const res = await rpc(
        "tools/call",
        { name, arguments: args },
        callTimeoutMs,
        signal,
      )
      return mapMcpCallResult(res)
    },

    async close(): Promise<void> {
      if (closed) return
      closed = true
      connected = false
      await transport.close()
    },
  }
}

// ---------------------------------------------------------------------------
// 1. stdio transport (local child process, newline-delimited JSON-RPC 2.0)
// ---------------------------------------------------------------------------

function createStdioTransport(
  config: Extract<McpServerConfig, { transport: "stdio" }>,
): RpcTransport {
  let child: ChildProcess | undefined
  let lineBuffer = ""
  let stderrTail = ""
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

  const rejectAll = (reason: Error) => {
    for (const entry of pending.values()) entry.reject(reason)
    pending.clear()
  }

  return {
    async start(signal?: AbortSignal): Promise<void> {
      if (child) return
      signal?.throwIfAborted()
      const proc = spawn(config.command, [...(config.args ?? [])], {
        cwd: config.cwd,
        env: config.env ? { ...process.env, ...config.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
      })
      child = proc

      proc.stderr?.on("data", (chunk: Buffer | string) => {
        stderrTail = (stderrTail + String(chunk)).slice(-2048)
      })
      proc.stdout?.on("data", (chunk: Buffer | string) => {
        lineBuffer += String(chunk)
        let nl = lineBuffer.indexOf("\n")
        while (nl >= 0) {
          const line = lineBuffer.slice(0, nl).trim()
          lineBuffer = lineBuffer.slice(nl + 1)
          if (line.startsWith("{")) {
            handleRpcMessage(line, pending)
          }
          nl = lineBuffer.indexOf("\n")
        }
      })
      proc.on("error", (err) => {
        rejectAll(new Error(`MCP stdio process error: ${errorMessage(err)}`))
      })
      proc.on("close", (code, sig) => {
        const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : ""
        rejectAll(new Error(`MCP stdio process exited (${code ?? sig ?? "closed"})${detail}`))
        child = undefined
      })
    },

    request(req: JsonRpcRequest, signal?: AbortSignal): Promise<unknown> {
      return new Promise((resolve, reject) => {
        if (!child?.stdin || child.killed) {
          reject(new Error("MCP stdio process is not running"))
          return
        }
        if (signal?.aborted) {
          reject(abortError(signal))
          return
        }
        const onAbort = () => {
          pending.delete(req.id)
          reject(abortError(signal))
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        pending.set(req.id, {
          resolve: (val) => {
            signal?.removeEventListener("abort", onAbort)
            resolve(val)
          },
          reject: (err) => {
            signal?.removeEventListener("abort", onAbort)
            reject(err)
          },
        })
        child.stdin.write(`${JSON.stringify(req)}\n`, (err) => {
          if (err) {
            signal?.removeEventListener("abort", onAbort)
            pending.delete(req.id)
            reject(err)
          }
        })
      })
    },

    async notify(note: JsonRpcNotification): Promise<void> {
      if (!child?.stdin || child.killed) return
      child.stdin.write(`${JSON.stringify(note)}\n`)
    },

    async close(): Promise<void> {
      rejectAll(new Error("MCP stdio transport closed"))
      const proc = child
      child = undefined
      if (!proc) return
      try {
        proc.stdin?.end()
      } catch {
        // ignore
      }
      if (proc.exitCode === null && !proc.killed) {
        proc.kill("SIGTERM")
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null) proc.kill("SIGKILL")
        }, 1_500)
        killTimer.unref?.()
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 2. Legacy HTTP+SSE transport (GET /sse -> event: endpoint + POST messages)
// ---------------------------------------------------------------------------

function createSseTransport(
  config: Extract<McpServerConfig, { transport: "sse" | "http" | "streamable-http" }>,
  connectTimeoutMs: number,
): RpcTransport {
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let streamAbort: AbortController | undefined
  let postUrl: string | undefined
  let endpointReady: Promise<string> | undefined
  let readerDone: Promise<void> | undefined

  const rejectAll = (reason: Error) => {
    for (const entry of pending.values()) entry.reject(reason)
    pending.clear()
  }

  return {
    async start(signal?: AbortSignal): Promise<void> {
      if (postUrl) return
      streamAbort = new AbortController()
      const connectSignal = combineWithTimeout(
        signal ? AbortSignal.any([signal, streamAbort.signal]) : streamAbort.signal,
        connectTimeoutMs,
      )
      const response = await fetch(config.url, {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          ...config.headers,
        },
        signal: streamAbort.signal,
      })
      if (!response.ok || !response.body) {
        throw new Error(`MCP SSE connect failed (${response.status}) at ${config.url}`)
      }

      const endpointDeferred = Promise.withResolvers<string>()
      endpointReady = endpointDeferred.promise
      const onConnectAbort = () => {
        endpointDeferred.reject(new Error(`Timed out waiting for MCP SSE endpoint event from ${config.url}`))
      }
      connectSignal?.addEventListener("abort", onConnectAbort, { once: true })

      const body = response.body
      readerDone = (async () => {
        try {
          for await (const frame of parseSseStream(body)) {
            if (frame.event === "endpoint") {
              const resolved = new URL(frame.data.trim(), config.url).toString()
              postUrl = resolved
              connectSignal?.removeEventListener("abort", onConnectAbort)
              endpointDeferred.resolve(resolved)
              continue
            }
            if (frame.data.trim().startsWith("{")) {
              handleRpcMessage(frame.data.trim(), pending)
            }
          }
          if (!postUrl) {
            endpointDeferred.reject(new Error("MCP SSE stream closed before sending endpoint event"))
          }
          rejectAll(new Error("MCP SSE stream closed"))
        } catch (err) {
          if (!streamAbort?.signal.aborted) {
            const wrapped = new Error(`MCP SSE stream error: ${errorMessage(err)}`)
            if (!postUrl) endpointDeferred.reject(wrapped)
            rejectAll(wrapped)
          }
        }
      })()

      await endpointReady
    },

    async request(req: JsonRpcRequest, signal?: AbortSignal): Promise<unknown> {
      const targetUrl = postUrl ?? (endpointReady ? await endpointReady : undefined)
      if (!targetUrl) throw new Error("MCP SSE transport is not connected")

      const waitPromise = new Promise<unknown>((resolve, reject) => {
        if (signal?.aborted) {
          reject(abortError(signal))
          return
        }
        const onAbort = () => {
          pending.delete(req.id)
          reject(abortError(signal))
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        pending.set(req.id, {
          resolve: (val) => {
            signal?.removeEventListener("abort", onAbort)
            resolve(val)
          },
          reject: (err) => {
            signal?.removeEventListener("abort", onAbort)
            reject(err)
          },
        })
      })

      const response = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...config.headers,
        },
        body: JSON.stringify(req),
        signal,
      })

      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300)
        pending.get(req.id)?.reject(new Error(`MCP SSE POST failed (${response.status}): ${detail}`))
        pending.delete(req.id)
        return waitPromise
      }

      // 兼容部分 SSE server 直接在 POST 200 响应体里返回 JSON-RPC 结果。
      const ct = response.headers.get("content-type") ?? ""
      if (ct.includes("application/json")) {
        const text = (await response.text().catch(() => "")).trim()
        if (text.startsWith("{")) {
          handleRpcMessage(text, pending)
        }
      } else {
        await response.body?.cancel().catch(() => undefined)
      }

      return waitPromise
    },

    async notify(note: JsonRpcNotification, signal?: AbortSignal): Promise<void> {
      const targetUrl = postUrl
      if (!targetUrl) return
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...config.headers,
        },
        body: JSON.stringify(note),
        signal,
      })
      await res.body?.cancel().catch(() => undefined)
    },

    async close(): Promise<void> {
      rejectAll(new Error("MCP SSE transport closed"))
      streamAbort?.abort("closed")
      postUrl = undefined
      if (readerDone) {
        await readerDone.catch(() => undefined)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 3. Streamable-HTTP transport (MCP 2025-03-26 single endpoint POST /mcp)
// ---------------------------------------------------------------------------

function createStreamableHttpTransport(
  config: Extract<McpServerConfig, { transport: "sse" | "http" | "streamable-http" }>,
): RpcTransport {
  let sessionId: string | undefined

  const baseHeaders = (): Record<string, string> => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    ...config.headers,
  })

  return {
    async start(): Promise<void> {
      // Streamable-HTTP establishes session on the initialize POST request.
    },

    async request(req: JsonRpcRequest, signal?: AbortSignal): Promise<unknown> {
      const response = await fetch(config.url, {
        method: "POST",
        headers: baseHeaders(),
        body: JSON.stringify(req),
        signal,
      })

      const incomingSession = response.headers.get("mcp-session-id")
      if (incomingSession) sessionId = incomingSession

      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300)
        throw new Error(`MCP HTTP error (${response.status}) at ${config.url}: ${detail}`)
      }

      const ct = response.headers.get("content-type") ?? ""
      if (ct.includes("text/event-stream")) {
        if (!response.body) {
          throw new Error("MCP Streamable-HTTP SSE response has empty body")
        }
        for await (const frame of parseSseStream(response.body)) {
          const raw = frame.data.trim()
          if (!raw.startsWith("{")) continue
          const parsed = safeParseJson(raw) as JsonRpcResponse | undefined
          if (parsed && parsed.id === req.id) {
            return unwrapRpcResult(parsed)
          }
        }
        throw new Error(`MCP Streamable-HTTP SSE stream ended without response for id=${req.id}`)
      }

      const rawText = (await response.text()).trim()
      const parsed = safeParseJson(rawText) as JsonRpcResponse | undefined
      if (!parsed) {
        throw new Error(`Invalid JSON-RPC response from ${config.url}: ${rawText.slice(0, 200)}`)
      }
      return unwrapRpcResult(parsed)
    },

    async notify(note: JsonRpcNotification, signal?: AbortSignal): Promise<void> {
      const res = await fetch(config.url, {
        method: "POST",
        headers: baseHeaders(),
        body: JSON.stringify(note),
        signal,
      })
      await res.body?.cancel().catch(() => undefined)
    },

    async close(): Promise<void> {
      if (!sessionId) return
      const sid = sessionId
      sessionId = undefined
      await fetch(config.url, {
        method: "DELETE",
        headers: {
          "mcp-session-id": sid,
          ...config.headers,
        },
        signal: AbortSignal.timeout(3_000),
      }).then((res) => res.body?.cancel().catch(() => undefined)).catch(() => undefined)
    },
  }
}

// ---------------------------------------------------------------------------
// Shared JSON-RPC / SSE / Content helpers
// ---------------------------------------------------------------------------

function handleRpcMessage(
  raw: string,
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>,
): void {
  const msg = safeParseJson(raw) as JsonRpcResponse | undefined
  if (!msg || typeof msg.id !== "number") return
  const slot = pending.get(msg.id)
  if (!slot) return
  pending.delete(msg.id)
  try {
    slot.resolve(unwrapRpcResult(msg))
  } catch (err) {
    slot.reject(err instanceof Error ? err : new Error(errorMessage(err)))
  }
}

function unwrapRpcResult(msg: JsonRpcResponse): unknown {
  if (msg.error) {
    const code = msg.error.code !== undefined ? ` (code ${msg.error.code})` : ""
    throw new Error(`MCP RPC error${code}: ${msg.error.message ?? "Unknown error"}`)
  }
  return msg.result
}

async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let eventName = "message"
  let dataLines: string[] = []

  const flush = (): { event: string; data: string } | undefined => {
    if (dataLines.length === 0) {
      eventName = "message"
      return undefined
    }
    const frame = { event: eventName, data: dataLines.join("\n") }
    eventName = "message"
    dataLines = []
    return frame
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl = buffer.indexOf("\n")
      while (nl >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "")
        buffer = buffer.slice(nl + 1)
        if (line === "") {
          const frame = flush()
          if (frame) yield frame
        } else if (!line.startsWith(":")) {
          const colon = line.indexOf(":")
          const field = colon >= 0 ? line.slice(0, colon) : line
          const rawVal = colon >= 0 ? line.slice(colon + 1) : ""
          const val = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal
          if (field === "event") eventName = val || "message"
          else if (field === "data") dataLines.push(val)
        }
        nl = buffer.indexOf("\n")
      }
    }
    const tail = flush()
    if (tail) yield tail
  } finally {
    reader.releaseLock()
  }
}

function parseToolInfo(raw: unknown): McpToolInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as { name?: unknown; description?: unknown; inputSchema?: unknown }
  if (typeof obj.name !== "string" || !obj.name.trim()) return undefined
  const schema =
    obj.inputSchema && typeof obj.inputSchema === "object" && !Array.isArray(obj.inputSchema)
      ? (obj.inputSchema as Record<string, unknown>)
      : { type: "object", properties: {} }
  const normalizedSchema: Record<string, unknown> = {
    type: "object",
    properties: {},
    ...schema,
  }
  return {
    name: obj.name.trim(),
    ...(typeof obj.description === "string" && obj.description.trim()
      ? { description: obj.description.trim() }
      : {}),
    inputSchema: normalizedSchema,
  }
}

function mapMcpCallResult(raw: unknown): ToolExecutionResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { text: String(raw ?? ""), isError: false }
  }
  const obj = raw as { content?: unknown; isError?: unknown }
  const isError = Boolean(obj.isError)
  const textParts: string[] = []
  const images: ImageAttachment[] = []

  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (!block || typeof block !== "object") continue
      const item = block as Record<string, unknown>
      if (item.type === "text" && typeof item.text === "string") {
        textParts.push(item.text)
      } else if (
        item.type === "image" &&
        typeof item.mimeType === "string" &&
        typeof item.data === "string" &&
        item.data.length > 0
      ) {
        if (SUPPORTED_IMAGE_MIMES.has(item.mimeType as ImageAttachment["mimeType"])) {
          images.push({
            mimeType: item.mimeType as ImageAttachment["mimeType"],
            data: item.data,
          })
        } else {
          textParts.push(`[Unsupported image: ${item.mimeType}]`)
        }
      } else if (
        item.type === "resource" &&
        item.resource &&
        typeof item.resource === "object"
      ) {
        const res = item.resource as { text?: unknown; uri?: unknown }
        if (typeof res.text === "string") textParts.push(res.text)
        else if (typeof res.uri === "string") textParts.push(`[Resource: ${res.uri}]`)
      } else {
        textParts.push(JSON.stringify(item))
      }
    }
  } else {
    textParts.push(JSON.stringify(raw))
  }

  const text = textParts.join("\n").trim() || (images.length > 0 ? `[MCP image result (${images.length})]` : "(empty MCP result)")
  return {
    text,
    isError,
    ...(images.length > 0 ? { images } : {}),
  }
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function combineWithTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  return reason instanceof Error ? reason : new Error(String(reason ?? "Aborted"))
}
