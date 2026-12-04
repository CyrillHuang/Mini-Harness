import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import { errorMessage } from "../core/utils.js"
import { agentStateDir } from "../session/storage-path.js"
import type { Tool } from "../types.js"
import { createMcpClient, type McpClient, type McpServerConfig } from "./client.js"

const IGNORED_CONFIG_ERRORS = new Set(["ENOENT", "EISDIR", "ENOTDIR", "EACCES"])

export type McpPluginOptions = {
  /** 显式传入的 MCP Server 配置（优先级最高，测试或嵌入场景用）。 */
  servers?: Readonly<Record<string, McpServerConfig>>
  /** 工作区路径（用于读取 <cwd>/.mini-agent/mcp.json）。 */
  cwd?: string
  /** 覆盖用户状态目录（用于读取 <stateDir>/mcp.json）。 */
  stateDir?: string
  env?: NodeJS.ProcessEnv
}

export type McpServerStatus = Readonly<{
  name: string
  transport: McpServerConfig["transport"]
  connected: boolean
  toolCount: number
  error?: string
}>

export type AttachedMcpHandle = Readonly<{
  listServers: () => readonly McpServerStatus[]
  close: () => Promise<void>
}>

/**
 * 轻量 MCP 挂载器：
 * - 按全局 <stateDir>/mcp.json → 项目 <cwd>/.mini-agent/mcp.json → MINI_AGENT_MCP_CONFIG 合并配置；
 * - 并发建连并调用 tools/list，将每个远程工具包装成标准 Tool 注册到 ToolRegistry；
 * - 任一 Server 不可达时隔离报错不阻断启动；返回 handle.close() 供 runtime dispose 统一释放连接与子进程。
 */
export async function attachMcpServers(
  ctx: Context,
  options: McpPluginOptions = {},
): Promise<AttachedMcpHandle> {
  const clients: McpClient[] = []
  const toolDisposers: Array<() => void> = []
  const statuses: McpServerStatus[] = []

  const servers = await loadMcpServerConfigs(options)
  const entries = Object.entries(servers)
  if (entries.length > 0) {
    await Promise.allSettled(
      entries.map(async ([serverName, config]) => {
        const client = createMcpClient(config)
        try {
          await client.connect()
          const remoteTools = await client.listTools()
          clients.push(client)

          const safeServer = sanitizeToolSegment(serverName)
          for (const remote of remoteTools) {
            const safeTool = sanitizeToolSegment(remote.name)
            const registeredName = `mcp__${safeServer}__${safeTool}`
            const tool: Tool = {
              schema: {
                type: "function",
                function: {
                  name: registeredName,
                  description: `[MCP: ${serverName}] ${remote.description ?? remote.name}`,
                  parameters: remote.inputSchema,
                },
              },
              execute: async (args, signal) => {
                const input =
                  args && typeof args === "object" && !Array.isArray(args)
                    ? (args as Record<string, unknown>)
                    : {}
                return client.callTool(remote.name, input, signal)
              },
            }
            toolDisposers.push(ctx.toolRegistry.register(tool))
          }

          statuses.push({
            name: serverName,
            transport: config.transport,
            connected: true,
            toolCount: remoteTools.length,
          })
        } catch (error) {
          await client.close().catch(() => undefined)
          const message = errorMessage(error)
          statuses.push({
            name: serverName,
            transport: config.transport,
            connected: false,
            toolCount: 0,
            error: message,
          })
          process.stderr.write(`[mcp] failed to connect "${serverName}": ${message}\n`)
        }
      }),
    )
  }

  return {
    listServers: () => statuses.slice(),
    async close() {
      for (const dispose of toolDisposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          // ignore
        }
      }
      const toClose = clients.splice(0)
      await Promise.allSettled(toClose.map((client) => client.close()))
    },
  }
}

/** 按优先级合并加载 mcp.json 配置（全局 < 项目 < 环境变量路径 < 显式入参）。 */
export async function loadMcpServerConfigs(
  options: McpPluginOptions = {},
): Promise<Record<string, McpServerConfig>> {
  const env = options.env ?? process.env
  const stateDir = options.stateDir ?? agentStateDir(env)
  const cwd = options.cwd ?? process.cwd()

  const candidatePaths: string[] = [
    join(stateDir, "mcp.json"),
    resolve(cwd, ".mini-agent", "mcp.json"),
  ]
  const envConfigPath = env.MINI_AGENT_MCP_CONFIG?.trim()
  if (envConfigPath) {
    candidatePaths.push(resolve(envConfigPath))
  }

  const merged: Record<string, McpServerConfig> = {}
  for (const filePath of candidatePaths) {
    const parsed = await readMcpConfigFile(filePath, env)
    Object.assign(merged, parsed)
  }
  if (options.servers) {
    Object.assign(merged, options.servers)
  }
  return merged
}

async function readMcpConfigFile(
  filePath: string,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, McpServerConfig>> {
  let raw: string
  try {
    raw = await readFile(filePath, "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && IGNORED_CONFIG_ERRORS.has(code)) return {}
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const root = parsed as { mcpServers?: unknown }
  const serversObj =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : {}

  const out: Record<string, McpServerConfig> = {}
  for (const [name, rawEntry] of Object.entries(serversObj)) {
    const config = parseServerEntry(rawEntry, env)
    if (config) out[name] = config
  }
  return out
}

function parseServerEntry(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): McpServerConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const entry = raw as Record<string, unknown>
  const rawType = typeof entry.transport === "string"
    ? entry.transport
    : typeof entry.type === "string"
      ? entry.type
      : undefined
  const transport = rawType?.trim().toLowerCase()

  if (transport === "stdio" || (!transport && typeof entry.command === "string")) {
    if (typeof entry.command !== "string" || !entry.command.trim()) return undefined
    const args = Array.isArray(entry.args)
      ? entry.args.filter((v): v is string => typeof v === "string")
      : undefined
    const serverEnv = expandStringRecord(entry.env, env)
    const cwd = typeof entry.cwd === "string" && entry.cwd.trim() ? entry.cwd.trim() : undefined
    return {
      transport: "stdio",
      command: entry.command.trim(),
      ...(args ? { args } : {}),
      ...(serverEnv ? { env: serverEnv } : {}),
      ...(cwd ? { cwd } : {}),
    }
  }

  if (
    transport === "sse" ||
    transport === "http" ||
    transport === "streamable-http" ||
    (!transport && typeof entry.url === "string")
  ) {
    if (typeof entry.url !== "string" || !entry.url.trim()) return undefined
    const resolvedTransport =
      transport === "sse" ? "sse" : transport === "http" ? "http" : "streamable-http"
    const headers = expandStringRecord(entry.headers, env)
    return {
      transport: resolvedTransport,
      url: entry.url.trim(),
      ...(headers ? { headers } : {}),
    }
  }

  return undefined
}

function expandStringRecord(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") continue
    out[k] = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, varName: string) => env[varName] ?? "")
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeToolSegment(name: string): string {
  const cleaned = name.trim().replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
  return cleaned || "tool"
}
