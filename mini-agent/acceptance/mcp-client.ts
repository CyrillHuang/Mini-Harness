import "./isolated-home.js"
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { WorkspaceRegistry } from "../core/workspace.js"
import { llmPlugin } from "../llm/service.js"
import { createMcpClient } from "../mcp/client.js"
import type { AssistantReply } from "../types.js"

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const ws = await mkdtemp(join(tmpdir(), "mini-agent-mcp-test-"))

// 1. Write a real stdio MCP server script (newline-delimited JSON-RPC 2.0)
const stdioScript = join(ws, "mock-stdio-mcp.mjs")
await writeFile(
  stdioScript,
  [
    'import readline from "node:readline"',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")',
    'rl.on("line", (line) => {',
    '  if (!line.trim()) return',
    '  const msg = JSON.parse(line)',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-stdio", version: "1.0.0" } } })',
    '  } else if (msg.method === "tools/list") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [',
    '      { name: "echo", description: "Echo input text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },',
    '      { name: "screenshot", description: "Capture PNG", inputSchema: { type: "object", properties: {} } },',
    '    ] } })',
    '  } else if (msg.method === "tools/call") {',
    '    if (msg.params?.name === "echo") {',
    '      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "stdio:" + String(msg.params.arguments?.text ?? "") }] } })',
    '    } else if (msg.params?.name === "screenshot") {',
    `      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "captured" }, { type: "image", mimeType: "image/png", data: ${JSON.stringify(PNG_BASE64)} }] } })`,
    '    } else {',
    '      send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "unknown tool" }] } })',
    '    }',
    '  }',
    '})',
  ].join("\n"),
  "utf8",
)

// 2. Start a real Legacy HTTP+SSE MCP server (matches Playwright MCP SSE used in Terminal-Bench 4.1)
const sseClients = new Map<string, ServerResponse>()
let sseReceivedAuth = ""
const sseServer = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  if (req.method === "GET" && url.pathname === "/sse") {
    sseReceivedAuth = String(req.headers.authorization ?? "")
    const sid = "sse-session-1"
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
    sseClients.set(sid, res)
    res.write(`event: endpoint\ndata: /messages?sessionId=${sid}\n\n`)
    req.on("close", () => sseClients.delete(sid))
    return
  }
  if (req.method === "POST" && url.pathname === "/messages") {
    const sid = url.searchParams.get("sessionId") ?? ""
    const stream = sseClients.get(sid)
    let raw = ""
    req.on("data", (chunk) => { raw += String(chunk) })
    req.on("end", () => {
      if (!stream) {
        res.writeHead(404)
        res.end("missing session")
        return
      }
      const msg = JSON.parse(raw) as { id?: number | string; method?: string; params?: Record<string, unknown> }
      res.writeHead(202)
      res.end("Accepted")
      if (msg.id === undefined) return
      let result: unknown
      if (msg.method === "initialize") {
        result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-sse", version: "1.0.0" } }
      } else if (msg.method === "tools/list") {
        result = {
          tools: [
            {
              name: "browser_navigate",
              description: "Navigate browser via SSE MCP",
              inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
            },
          ],
        }
      } else if (msg.method === "tools/call") {
        const args = (msg.params?.arguments ?? {}) as { url?: string }
        result = { content: [{ type: "text", text: `navigated:${args.url ?? ""}` }] }
      }
      stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`)
    })
    return
  }
  res.writeHead(404)
  res.end()
})

// 3. Start a real Streamable-HTTP MCP server (MCP 2025-03-26 single endpoint POST /mcp)
let httpSessionClosed = false
const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  if (url.pathname !== "/mcp") {
    res.writeHead(404)
    res.end()
    return
  }
  if (req.method === "DELETE") {
    if (req.headers["mcp-session-id"] === "http-sid-42") {
      httpSessionClosed = true
    }
    res.writeHead(204)
    res.end()
    return
  }
  if (req.method === "POST") {
    let raw = ""
    req.on("data", (chunk) => { raw += String(chunk) })
    req.on("end", () => {
      const msg = JSON.parse(raw) as { id?: number | string; method?: string; params?: Record<string, unknown> }
      if (msg.id === undefined) {
        res.writeHead(202)
        res.end()
        return
      }
      if (msg.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "http-sid-42",
        })
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-http", version: "1.0.0" } },
        }))
        return
      }
      assert.equal(req.headers["mcp-session-id"], "http-sid-42", "Streamable-HTTP must echo Mcp-Session-Id header")
      if (msg.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "stream_sum",
                description: "Sum two numbers over Streamable-HTTP SSE response",
                inputSchema: {
                  type: "object",
                  properties: { a: { type: "number" }, b: { type: "number" } },
                  required: ["a", "b"],
                },
              },
            ],
          },
        }))
        return
      }
      if (msg.method === "tools/call") {
        const args = (msg.params?.arguments ?? {}) as { a?: number; b?: number }
        // Reply using text/event-stream to exercise Streamable-HTTP SSE upgrade path
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `sum=${Number(args.a) + Number(args.b)}` }] },
        })}\n\n`)
        res.end()
        return
      }
    })
    return
  }
  res.writeHead(405)
  res.end()
})

await new Promise<void>((resolve) => sseServer.listen(0, "127.0.0.1", resolve))
await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
const ssePort = (sseServer.address() as { port: number }).port
const httpPort = (httpServer.address() as { port: number }).port

try {
  // Direct client checks for all 3 transports
  const stdioClient = createMcpClient({
    transport: "stdio",
    command: process.execPath,
    args: [stdioScript],
  })
  await stdioClient.connect()
  const stdioTools = await stdioClient.listTools()
  assert.deepEqual(stdioTools.map((t) => t.name), ["echo", "screenshot"])
  const echoRes = await stdioClient.callTool("echo", { text: "hello" })
  assert.equal(echoRes.isError, false)
  assert.equal(echoRes.text, "stdio:hello")
  const shotRes = await stdioClient.callTool("screenshot", {})
  assert.equal(shotRes.isError, false)
  assert.equal(shotRes.images?.length, 1)
  assert.equal(shotRes.images?.[0]?.mimeType, "image/png")
  assert.equal(shotRes.images?.[0]?.data, PNG_BASE64)
  await stdioClient.close()

  const httpClient = createMcpClient({
    transport: "streamable-http",
    url: `http://127.0.0.1:${httpPort}/mcp`,
  })
  await httpClient.connect()
  const httpTools = await httpClient.listTools()
  assert.deepEqual(httpTools.map((t) => t.name), ["stream_sum"])
  const sumRes = await httpClient.callTool("stream_sum", { a: 19, b: 23 })
  assert.equal(sumRes.text, "sum=42")
  await httpClient.close()
  assert.equal(httpSessionClosed, true, "Streamable-HTTP close should send DELETE with Mcp-Session-Id")

  // End-to-end plugin integration via MINI_AGENT_MCP_CONFIG (SSE + stdio + broken server isolation)
  const mcpConfigPath = join(ws, "mcp.json")
  await writeFile(
    mcpConfigPath,
    JSON.stringify({
      mcpServers: {
        playwright: {
          type: "sse",
          url: `http://127.0.0.1:${ssePort}/sse`,
          headers: { Authorization: "Bearer ${TEST_MCP_TOKEN}" },
        },
        local_tools: {
          type: "stdio",
          command: process.execPath,
          args: [stdioScript],
        },
        dead_server: {
          type: "http",
          url: "http://127.0.0.1:1/unreachable",
        },
      },
    }),
    "utf8",
  )

  const prevConfigEnv = process.env.MINI_AGENT_MCP_CONFIG
  const prevTokenEnv = process.env.TEST_MCP_TOKEN
  process.env.MINI_AGENT_MCP_CONFIG = mcpConfigPath
  process.env.TEST_MCP_TOKEN = "secret-mcp-42"

  try {
    const ctx = new Context()
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(llmPlugin)

    let step = 0
    let observedImageCount = 0
    let observedNavText = ""
    ctx.llm.registerAdapter("mcp-e2e", {
      model: "mcp-model",
      async call(messages, tools): Promise<AssistantReply> {
        step += 1
        const names = tools.map((t) => t.function.name)
        assert.ok(names.includes("mcp__playwright__browser_navigate"), `missing SSE tool in ${JSON.stringify(names)}`)
        assert.ok(names.includes("mcp__local_tools__screenshot"), `missing stdio tool in ${JSON.stringify(names)}`)
        if (step === 1) {
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [
              { id: "mc-1", name: "mcp__playwright__browser_navigate", arguments: JSON.stringify({ url: "https://example.test" }) },
              { id: "mc-2", name: "mcp__local_tools__screenshot", arguments: "{}" },
            ],
          }
        }
        const navMsg = messages.find((m) => m.role === "tool" && m.toolCallId === "mc-1")
        const shotMsg = messages.find((m) => m.role === "tool" && m.toolCallId === "mc-2")
        if (navMsg?.role === "tool") observedNavText = navMsg.text
        if (shotMsg?.role === "tool") observedImageCount = shotMsg.images?.length ?? 0
        return { role: "assistant", text: "MCP flow complete.", finishReason: "stop" }
      },
    })

    const runtime = await installAgentRuntime(ctx, { provider: "mcp-e2e" })
    const session = runtime.context.sessions.create({ cwd: ws, name: "MCP E2E" })
    runtime.context.sessions.select(session.sessionId)

    const result = await runtime.context.agent.run({ userText: "Navigate and capture screenshot" })
    assert.equal(result.reason.kind, "completed", `agent run failed: ${JSON.stringify(result.reason)}`)
    assert.equal(sseReceivedAuth, "Bearer secret-mcp-42", "MCP header ${ENV_VAR} expansion must work")
    assert.equal(observedNavText, "navigated:https://example.test")
    assert.equal(observedImageCount, 1, "MCP image tool output must flow into Agent session & next LLM step")

    await runtime.dispose()
    await ctx.fiber.dispose()
  } finally {
    if (prevConfigEnv === undefined) delete process.env.MINI_AGENT_MCP_CONFIG
    else process.env.MINI_AGENT_MCP_CONFIG = prevConfigEnv
    if (prevTokenEnv === undefined) delete process.env.TEST_MCP_TOKEN
    else process.env.TEST_MCP_TOKEN = prevTokenEnv
  }

  console.log("mcp client (stdio, sse, streamable-http) and plugin acceptance passed")
} finally {
  for (const res of sseClients.values()) res.end()
  sseServer.close()
  httpServer.close()
  await rm(ws, { recursive: true, force: true })
}
