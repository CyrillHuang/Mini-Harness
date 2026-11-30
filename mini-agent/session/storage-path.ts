import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { basename, isAbsolute, join, resolve } from "node:path"

/** 返回 Agent 的用户级状态目录。 */
export function agentStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MINI_AGENT_HOME?.trim()
  if (override) return resolve(override)

  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim()
    return join(localAppData || homedir(), "mini-agent")
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "mini-agent")
  }

  const stateHome = env.XDG_STATE_HOME?.trim()
  return join(
    stateHome && isAbsolute(stateHome)
      ? stateHome
      : join(homedir(), ".local", "state"),
    "mini-agent",
  )
}

/** 校验 Session ID 字符合法性，防止路径穿越。 */
export function validateSessionId(sessionId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    throw new Error("session id contains invalid characters")
  }
  return sessionId
}

/** 为项目工作区生成可读且不冲突的子目录名：<项目名>-<8位路径哈希>。 */
export function workspaceBucket(cwd: string): string {
  const canonical = resolve(cwd)
  const rawName = basename(canonical)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  const label = rawName || "workspace"
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8)
  return `${label}-${hash}`
}

/** 返回按项目子目录存放的 Session JSONL 文件路径。 */
export function workspaceSessionPath(
  cwd: string,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  validateSessionId(sessionId)
  return join(sessionsDir(env), workspaceBucket(cwd), `${sessionId}.jsonl`)
}

/** 返回兼容旧版平铺结构的 Session JSONL 文件路径。 */
export function sessionPath(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  validateSessionId(sessionId)
  return join(sessionsDir(env), `${sessionId}.jsonl`)
}

/** 返回 Session 根目录。 */
export function sessionsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(agentStateDir(env), "sessions")
}

/** 返回 Session Catalog 文件路径。 */
export function sessionCatalogPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(agentStateDir(env), "catalog.json")
}
