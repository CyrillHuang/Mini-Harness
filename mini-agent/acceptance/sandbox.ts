import "./isolated-home.js"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  addPermissionRule,
  loadApprovalMode,
  loadPermissionRules,
  loadSandboxConfig,
  saveApprovalMode,
  saveSandboxMode,
  saveSandboxNetwork,
} from "../tools/permission-rules.js"
import {
  buildBwrapSpawnSpec,
  buildSeatbeltSpawnSpec,
  confineBashCommand,
  scrubSandboxEnv,
} from "../tools/sandbox.js"

const fakeHome = await mkdtemp(join(tmpdir(), "mini-agent-sandbox-home-"))
const fakeState = await mkdtemp(join(tmpdir(), "mini-agent-sandbox-state-"))
const wsDir = await mkdtemp(join(tmpdir(), "mini-agent-sandbox-ws-"))
const env: NodeJS.ProcessEnv = { MINI_AGENT_HOME: fakeState }

try {
  // Prepare realistic sensitive credential targets inside fakeHome & fakeState
  await mkdir(join(fakeHome, ".ssh"), { recursive: true })
  await writeFile(join(fakeHome, ".ssh", "id_rsa"), "PRIVATE KEY", "utf8")
  await writeFile(join(fakeHome, ".netrc"), "machine x password y", "utf8")
  await writeFile(join(fakeState, "auth.json"), "{\"deepseek\":{\"apiKey\":\"sk-secret\"}}", "utf8")

  // 1. Environment scrubbing removes secrets and redirects caches to /tmp
  const scrubbed = scrubSandboxEnv({
    PATH: "/usr/bin:/bin",
    HOME: fakeHome,
    LANG: "en_US.UTF-8",
    DEEPSEEK_API_KEY: "sk-123",
    GITHUB_TOKEN: "ghp-456",
    AWS_SECRET_ACCESS_KEY: "aws-789",
    DB_PASSWORD: "pw",
  })
  assert.equal(scrubbed.PATH, "/usr/bin:/bin")
  assert.equal(scrubbed.HOME, fakeHome)
  assert.equal(scrubbed.DEEPSEEK_API_KEY, undefined)
  assert.equal(scrubbed.GITHUB_TOKEN, undefined)
  assert.equal(scrubbed.AWS_SECRET_ACCESS_KEY, undefined)
  assert.equal(scrubbed.DB_PASSWORD, undefined)
  assert.equal(scrubbed.TMPDIR, "/tmp")
  assert.equal(scrubbed.XDG_CACHE_HOME, "/tmp/.cache")

  // 2. Linux bwrap spec: workspace-write (offline by default) + credential masks
  const bwrapWs = buildBwrapSpawnSpec("echo hello", {
    mode: "workspace-write",
    cwd: wsDir,
    allowNetwork: false,
    homeDir: fakeHome,
    stateDir: fakeState,
    env: { PATH: "/usr/bin", DEEPSEEK_API_KEY: "sk-secret" },
  })
  assert.equal(bwrapWs.command, "bwrap")
  assert.ok(bwrapWs.args.includes("--ro-bind"))
  assert.ok(bwrapWs.args.includes("--unshare-pid"))
  assert.ok(bwrapWs.args.includes("--unshare-ipc"))
  assert.ok(bwrapWs.args.includes("--unshare-net"), "offline default must include --unshare-net")
  assert.ok(bwrapWs.args.includes("--die-with-parent"))
  assert.ok(bwrapWs.args.includes("--bind"), "workspace-write must bind-mount workspace writable")
  assert.ok(bwrapWs.args.includes(join(fakeHome, ".ssh")), "must mask ~/.ssh")
  assert.ok(bwrapWs.args.includes(join(fakeState, "auth.json")), "must mask auth.json")
  assert.ok(bwrapWs.args.includes(join(fakeHome, ".netrc")), "must mask ~/.netrc")
  assert.equal(bwrapWs.env.DEEPSEEK_API_KEY, undefined)

  // workspace-write with allowNetwork: true omits --unshare-net
  const bwrapNet = buildBwrapSpawnSpec("pnpm install", {
    mode: "workspace-write",
    cwd: wsDir,
    allowNetwork: true,
    homeDir: fakeHome,
    stateDir: fakeState,
  })
  assert.ok(!bwrapNet.args.includes("--unshare-net"))

  // read-only mounts workspace with --ro-bind (not writable --bind)
  const bwrapRo = buildBwrapSpawnSpec("ls", {
    mode: "read-only",
    cwd: wsDir,
    allowNetwork: false,
    homeDir: fakeHome,
    stateDir: fakeState,
  })
  assert.ok(!bwrapRo.args.includes("--bind"), "read-only must not bind-mount workspace writable")
  assert.ok(bwrapRo.args.includes("--unshare-net"))

  // 3. macOS Seatbelt profile checks
  const seatbelt = buildSeatbeltSpawnSpec("echo hi", {
    mode: "workspace-write",
    cwd: wsDir,
    allowNetwork: false,
    homeDir: fakeHome,
    stateDir: fakeState,
  })
  assert.equal(seatbelt.command, "sandbox-exec")
  const profile = seatbelt.args[1] ?? ""
  assert.ok(profile.includes("(deny file-write*)"))
  assert.ok(profile.includes("(deny network-outbound)"))
  assert.ok(profile.includes(join(fakeState, "auth.json")))
  assert.ok(profile.includes(join(fakeHome, ".ssh")))

  // 4. Fail-Loud guarantee when sandbox is enabled but backend is unavailable
  const offSpec = confineBashCommand("echo ok", wsDir, { mode: "off", allowNetwork: false })
  assert.notEqual(offSpec.command, "bwrap")
  assert.notEqual(offSpec.command, "sandbox-exec")

  assert.throws(
    () =>
      confineBashCommand(
        "echo should-fail-loud",
        wsDir,
        { mode: "workspace-write", allowNetwork: false },
        { probe: { backend: "none", available: false, reason: "bwrap not installed" } },
      ),
    /unavailable.*bwrap not installed/i,
  )

  const okSpec = confineBashCommand(
    "echo confined",
    wsDir,
    { mode: "workspace-write", allowNetwork: false },
    {
      homeDir: fakeHome,
      stateDir: fakeState,
      probe: { backend: "bwrap", available: true },
    },
  )
  assert.equal(okSpec.command, "bwrap")

  // 5. Persistence in settings.json defaults to workspace-write + offline (DSH secure-by-default)
  assert.deepEqual(loadSandboxConfig(env), { mode: "workspace-write", allowNetwork: false })
  saveApprovalMode("auto", env)
  addPermissionRule("allow", "bash:git status *", env)
  assert.deepEqual(saveSandboxMode("read-only", env), {
    mode: "read-only",
    allowNetwork: false,
  })
  assert.deepEqual(saveSandboxNetwork(true, env), {
    mode: "read-only",
    allowNetwork: true,
  })
  assert.deepEqual(loadSandboxConfig(env), { mode: "read-only", allowNetwork: true })
  assert.equal(loadApprovalMode(env), "auto")
  assert.deepEqual(loadPermissionRules(env).allow, ["bash:git status *"])

  console.log("OS sandbox backend, fail-loud guard, env scrubbing, and settings acceptance passed")
} finally {
  await rm(fakeHome, { recursive: true, force: true })
  await rm(fakeState, { recursive: true, force: true })
  await rm(wsDir, { recursive: true, force: true })
}
