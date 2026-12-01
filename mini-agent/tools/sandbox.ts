import { spawnSync } from "node:child_process"
import { existsSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { agentStateDir } from "../session/storage-path.js"

export type SandboxMode = "off" | "workspace-write" | "read-only"

export const SANDBOX_MODES: readonly SandboxMode[] = [
  "workspace-write",
  "read-only",
  "off",
]
export const DEFAULT_SANDBOX_MODE: SandboxMode = "workspace-write"
export const DEFAULT_SANDBOX_NETWORK = false

export function isSandboxMode(value: string): value is SandboxMode {
  return value === "off" || value === "workspace-write" || value === "read-only"
}

export type SandboxConfig = Readonly<{
  mode: SandboxMode
  allowNetwork: boolean
}>

export type SandboxPolicy = Readonly<{
  mode: SandboxMode
  cwd: string
  allowNetwork: boolean
  stateDir: string
  homeDir: string
  env?: NodeJS.ProcessEnv
}>

export type SpawnSpec = Readonly<{
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
}>

export type SandboxProbeResult = Readonly<{
  backend: "bwrap" | "seatbelt" | "none"
  available: boolean
  reason?: string
}>

type SensitiveMasks = Readonly<{
  dirs: readonly string[]
  files: readonly string[]
}>

const SENSITIVE_ENV_KEY = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|PRIVATE)/i

const SENSITIVE_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".kube", ".docker"] as const
const SENSITIVE_HOME_FILES = [".netrc", ".npmrc", ".git-credentials"] as const

let cachedProbe: SandboxProbeResult | undefined

/** 重置探针缓存（测试或用户现场装完 bubblewrap 后重新探测用）。 */
export function resetSandboxProbeCache(): void {
  cachedProbe = undefined
}

/**
 * 通过真实子进程探针检查本机 OS 沙箱是否真正可用（不仅检查 which）：
 * - Linux：执行 bwrap --ro-bind / / ... -- true（同时验证 user namespace 权限）
 * - macOS：执行 sandbox-exec -p "(version 1)(allow default)" true
 * - Windows：明确返回 unavailable，绝不假装隔离
 */
export function probeSandbox(forceRefresh = false): SandboxProbeResult {
  if (cachedProbe && !forceRefresh) return cachedProbe

  if (process.platform === "linux") {
    const res = spawnSync(
      "bwrap",
      [
        "--ro-bind", "/", "/",
        "--dev", "/dev",
        "--proc", "/proc",
        "--tmpfs", "/tmp",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-net",
        "--",
        "true",
      ],
      { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "pipe"] },
    )
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code
      cachedProbe = {
        backend: "none",
        available: false,
        reason: code === "ENOENT"
          ? "bubblewrap (bwrap) is not installed. Install via: sudo apt install bubblewrap"
          : `bwrap probe failed: ${res.error.message}`,
      }
      return cachedProbe
    }
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || `exit code ${res.status}`).trim()
      cachedProbe = {
        backend: "none",
        available: false,
        reason: `bwrap cannot create sandbox namespace: ${detail}`,
      }
      return cachedProbe
    }
    cachedProbe = { backend: "bwrap", available: true }
    return cachedProbe
  }

  if (process.platform === "darwin") {
    const res = spawnSync(
      "sandbox-exec",
      ["-p", "(version 1)(allow default)", "true"],
      { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "pipe"] },
    )
    if (res.error || res.status !== 0) {
      const detail = res.error?.message ?? (res.stderr || `exit code ${res.status}`).trim()
      cachedProbe = {
        backend: "none",
        available: false,
        reason: `sandbox-exec probe failed: ${detail}`,
      }
      return cachedProbe
    }
    cachedProbe = { backend: "seatbelt", available: true }
    return cachedProbe
  }

  cachedProbe = {
    backend: "none",
    available: false,
    reason: `OS process sandbox is not supported on ${process.platform}`,
  }
  return cachedProbe
}

/** 清洗发给沙箱子进程的环境变量：剔除潜在密钥/Token，并将缓存目录重定向到沙箱可写 /tmp。 */
export function scrubSandboxEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_KEY.test(key)) continue
    clean[key] = value
  }
  clean.TMPDIR = "/tmp"
  clean.TEMP = "/tmp"
  clean.TMP = "/tmp"
  clean.XDG_CACHE_HOME = "/tmp/.cache"
  clean.npm_config_cache = "/tmp/.npm-cache"
  return clean
}

/** 收集宿主机上实际存在且需要被遮蔽的凭据目录与文件（排除包含当前工作区的路径）。 */
export function collectSensitiveMasks(
  homeDir: string,
  stateDir: string,
  canonicalCwd: string,
): SensitiveMasks {
  const dirs: string[] = []
  const files: string[] = []

  const addIfExists = (candidate: string, kind: "dir" | "file") => {
    if (!existsSync(candidate)) return
    let real: string
    try {
      real = realpathSync(candidate)
    } catch {
      return
    }
    if (isSameOrParent(real, canonicalCwd)) return
    try {
      const st = statSync(real)
      if (kind === "dir" && st.isDirectory()) dirs.push(real)
      if (kind === "file" && st.isFile()) files.push(real)
    } catch {
      // ignore races
    }
  }

  for (const rel of SENSITIVE_HOME_DIRS) {
    addIfExists(join(homeDir, rel), "dir")
  }
  for (const rel of SENSITIVE_HOME_FILES) {
    addIfExists(join(homeDir, rel), "file")
  }
  addIfExists(join(stateDir, "auth.json"), "file")
  addIfExists(join(stateDir, "providers.json"), "file")

  return { dirs, files }
}

/** 构造 Linux Bubblewrap (bwrap) 沙箱启动参数。 */
export function buildBwrapSpawnSpec(
  shellCommand: string,
  policy: SandboxPolicy,
): SpawnSpec {
  const canonicalCwd = safeRealpath(policy.cwd)
  const masks = collectSensitiveMasks(policy.homeDir, policy.stateDir, canonicalCwd)
  const shellBin = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh"

  const args: string[] = [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--unshare-pid",
    "--unshare-ipc",
    "--die-with-parent",
  ]
  if (!policy.allowNetwork) {
    args.push("--unshare-net")
  }

  // 在 --tmpfs /tmp 之后再挂载工作区，确保即使工作区位于 /tmp 下也能正确可见并受权限控制。
  if (policy.mode === "workspace-write") {
    args.push("--bind", canonicalCwd, canonicalCwd)
  } else if (policy.mode === "read-only") {
    args.push("--ro-bind", canonicalCwd, canonicalCwd)
  }

  // 遮蔽敏感凭据目录与密钥文件，防止沙箱内通过只读根偷读 auth.json / ~/.ssh 等。
  for (const dir of masks.dirs) {
    args.push("--tmpfs", dir)
  }
  for (const file of masks.files) {
    args.push("--ro-bind", "/dev/null", file)
  }

  args.push("--chdir", canonicalCwd, "--", shellBin, "-c", shellCommand)
  return {
    command: "bwrap",
    args,
    env: scrubSandboxEnv(policy.env),
  }
}

/** 构造 macOS sandbox-exec (Seatbelt) 沙箱启动参数。 */
export function buildSeatbeltSpawnSpec(
  shellCommand: string,
  policy: SandboxPolicy,
): SpawnSpec {
  const canonicalCwd = safeRealpath(policy.cwd)
  const masks = collectSensitiveMasks(policy.homeDir, policy.stateDir, canonicalCwd)
  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write* (subpath \"/tmp\") (subpath \"/private/tmp\") (literal \"/dev/null\"))",
  ]
  if (policy.mode === "workspace-write") {
    lines.push(`(allow file-write* (subpath ${seatbeltQuote(canonicalCwd)}))`)
  }
  for (const dir of masks.dirs) {
    lines.push(`(deny file-read* (subpath ${seatbeltQuote(dir)}))`)
  }
  for (const file of masks.files) {
    lines.push(`(deny file-read* (literal ${seatbeltQuote(file)}))`)
  }
  if (!policy.allowNetwork) {
    lines.push("(deny network-outbound)")
    lines.push("(deny network-inbound)")
  }
  const shellBin = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh"
  return {
    command: "sandbox-exec",
    args: ["-p", lines.join("\n"), shellBin, "-c", shellCommand],
    env: scrubSandboxEnv(policy.env),
  }
}

/**
 * 为 bash 工具生成最终的进程启动规格：
 * - mode === "off"：按原宿主机 shell 执行（零开销）
 * - mode === "workspace-write" | "read-only"：
 *   校验真实探针结果；后端不可用时严格 Fail-Loud 抛错，绝不静默降级裸跑。
 */
export function confineBashCommand(
  shellCommand: string,
  cwd: string | undefined,
  config: SandboxConfig,
  options: {
    env?: NodeJS.ProcessEnv
    homeDir?: string
    stateDir?: string
    probe?: SandboxProbeResult
  } = {},
): SpawnSpec {
  const baseEnv = options.env ?? process.env
  if (config.mode === "off") {
    if (process.platform === "win32") {
      return {
        command: baseEnv.ComSpec || "cmd.exe",
        args: ["/d", "/s", "/c", shellCommand],
        env: baseEnv,
      }
    }
    return {
      command: baseEnv.SHELL || "/bin/bash",
      args: ["-lc", shellCommand],
      env: baseEnv,
    }
  }

  const probe = options.probe ?? probeSandbox()
  if (!probe.available) {
    throw new Error(
      `Sandbox mode "${config.mode}" is enabled but unavailable: ${probe.reason ?? "no supported sandbox backend"}. ` +
      "Install bubblewrap (Linux) or switch to /sandbox off.",
    )
  }

  const policy: SandboxPolicy = {
    mode: config.mode,
    cwd: cwd ?? process.cwd(),
    allowNetwork: config.allowNetwork,
    homeDir: options.homeDir ?? homedir(),
    stateDir: options.stateDir ?? agentStateDir(baseEnv),
    env: baseEnv,
  }

  if (probe.backend === "bwrap") {
    return buildBwrapSpawnSpec(shellCommand, policy)
  }
  if (probe.backend === "seatbelt") {
    return buildSeatbeltSpawnSpec(shellCommand, policy)
  }

  throw new Error(`Unsupported sandbox backend: ${probe.backend}`)
}

function safeRealpath(targetPath: string): string {
  const abs = resolve(targetPath)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function isSameOrParent(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep))
}

function seatbeltQuote(value: string): string {
  return JSON.stringify(value)
}
