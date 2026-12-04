import "./isolated-home.js"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { JobService } from "../jobs/service.js"
import { PromptService } from "../prompt/service.js"
import { approvalPlugin } from "../tools/approval.js"
import { basicToolsPlugin } from "../tools/basic.js"
import { createGlobTool, createGrepTool } from "../tools/explore.js"
import { createBashTool } from "../tools/bash.js"
import { toolPolicyPlugin } from "../tools/policy.js"
import { toolRegistryPlugin } from "../tools/registry.js"
import { workspaceGuardPlugin } from "../tools/workspace-guard.js"

const wsDir = await mkdtemp(join(tmpdir(), "mini-agent-m4-ws-"))
const outsideDir = await mkdtemp(join(tmpdir(), "mini-agent-m4-out-"))

try {
  await writeFile(join(outsideDir, "secret.txt"), "top-secret", "utf8")
  await symlink(outsideDir, join(wsDir, "escape-link"))

  const ctx = new Context()
  await ctx.plugin(PromptService)
  await ctx.plugin(approvalPlugin)
  await ctx.plugin(toolRegistryPlugin)
  await ctx.plugin(toolPolicyPlugin)
  await ctx.plugin(workspaceGuardPlugin)
  await ctx.plugin(JobService)
  await ctx.plugin(basicToolsPlugin)

  let approvalPrompts = 0
  const removeApproval = ctx.on("approval/request", async () => {
    approvalPrompts += 1
    return "allowed-once"
  })

  // 1. Guard rejects symlink escape BEFORE prompting approval (for both read & write)
  const readEscape = await ctx.toolRegistry.execute({
    id: "r1",
    name: "read",
    arguments: JSON.stringify({ path: "escape-link/secret.txt" }),
  }, { cwd: wsDir })
  if (!readEscape.isError || !readEscape.text.includes("symlink")) {
    throw new Error(`read symlink escape was not blocked: ${JSON.stringify(readEscape)}`)
  }

  const writeEscape = await ctx.toolRegistry.execute({
    id: "w1",
    name: "write",
    arguments: JSON.stringify({ path: "escape-link/pwn.txt", content: "bad" }),
  }, { cwd: wsDir })
  if (!writeEscape.isError || approvalPrompts !== 0) {
    throw new Error(`write symlink escape prompted approval or passed: prompts=${approvalPrompts}, res=${JSON.stringify(writeEscape)}`)
  }

  // 2. Schema validation rejects missing required fields without prompting approval
  const badArgs = await ctx.toolRegistry.execute({
    id: "w2",
    name: "write",
    arguments: JSON.stringify({ path: "ok.txt" }),
  }, { cwd: wsDir })
  if (!badArgs.isError || !badArgs.text.includes("content") || approvalPrompts !== 0) {
    throw new Error(`schema validation did not block before approval: ${JSON.stringify(badArgs)}`)
  }

  // 3. write creates nested parent dirs + edit preserves $& / $$ safely
  const wOk = await ctx.toolRegistry.execute({
    id: "w3",
    name: "write",
    arguments: JSON.stringify({ path: "nested/dir/code.ts", content: "const x = 1\nconst y = 2\n" }),
  }, { cwd: wsDir })
  if (wOk.isError) throw new Error(`nested write failed: ${wOk.text}`)

  const eOk = await ctx.toolRegistry.execute({
    id: "e1",
    name: "edit",
    arguments: JSON.stringify({
      path: "nested/dir/code.ts",
      oldText: "const x = 1",
      newText: "const x = '$& $$ $1'",
    }),
  }, { cwd: wsDir })
  if (eOk.isError) throw new Error(`edit failed: ${eOk.text}`)
  const edited = await readFile(join(wsDir, "nested/dir/code.ts"), "utf8")
  if (!edited.includes("const x = '$& $$ $1'")) {
    throw new Error(`edit corrupted replacement patterns: ${edited}`)
  }

  // 4. Parallel read-only exploration tools: list, glob, grep, read(offset/limit)
  const listRes = await ctx.toolRegistry.execute({ id: "l1", name: "list", arguments: "{}" }, { cwd: wsDir })
  const globRes = await ctx.toolRegistry.execute({ id: "g1", name: "glob", arguments: JSON.stringify({ pattern: "**/*.ts" }) }, { cwd: wsDir })
  const grepRes = await ctx.toolRegistry.execute({ id: "gr1", name: "grep", arguments: JSON.stringify({ pattern: "const y" }) }, { cwd: wsDir })
  const readPaged = await ctx.toolRegistry.execute({
    id: "r2",
    name: "read",
    arguments: JSON.stringify({ path: "nested/dir/code.ts", offset: 2, limit: 1 }),
  }, { cwd: wsDir })
  if (listRes.isError || !listRes.text.includes("nested/")) throw new Error(`list failed: ${listRes.text}`)
  if (globRes.isError || !globRes.text.includes("nested/dir/code.ts")) throw new Error(`glob failed: ${globRes.text}`)
  if (grepRes.isError || !grepRes.text.includes("nested/dir/code.ts:2:")) throw new Error(`grep failed: ${grepRes.text}`)
  if (readPaged.isError || !readPaged.text.includes("const y = 2")) throw new Error(`paged read failed: ${readPaged.text}`)

  // 5. ApprovalService respects AbortSignal without deadlocking
  removeApproval()
  const removeHang = ctx.on("approval/request", () => new Promise(() => {}))
  const abort = new AbortController()
  const pendingApproval = ctx.approval.request({
    callId: "hang-1",
    toolName: "bash",
    reason: "test abort",
  }, abort.signal)
  setTimeout(() => abort.abort("cancelled-by-test"), 20)
  let aborted = false
  try {
    await pendingApproval
  } catch {
    aborted = true
  }
  removeHang()
  if (!aborted) throw new Error("ApprovalService.request did not abort cleanly")

  // 6. JobService.list() without ownerSession returns session-owned jobs (GUI guard fix!)
  const ownedJob = ctx.jobs.start({
    kind: "bash",
    label: "owned-job",
    ownerSession: "session-owned-1",
    run: ({ write }) => {
      write("hello-job\n")
    },
  })
  await ctx.jobs.wait(ownedJob.id, 1000, "session-owned-1")
  const allJobs = ctx.jobs.list()
  if (!allJobs.some((j) => j.id === ownedJob.id)) {
    throw new Error("JobService.list() hid session-owned jobs when called without ownerSession")
  }
  const otherSessionJobs = ctx.jobs.list("session-other")
  if (otherSessionJobs.some((j) => j.id === ownedJob.id)) {
    throw new Error("JobService.list(otherSession) leaked another session's job")
  }

  // 7. bash foreground timeout works + default timeout is 120s + head/tail output preservation & spill
  const bashSchema = ctx.toolRegistry.schemas().find((s) => s.function.name === "bash")
  assert.ok(bashSchema, "bash tool should be registered")
  const timeoutDesc = String(
    ((bashSchema.function.parameters as { properties?: Record<string, { description?: string }> })
      .properties?.timeout_ms?.description) ?? "",
  )
  assert.ok(timeoutDesc.includes("120000"), `expected default bash timeout 120000ms, got: ${timeoutDesc}`)

  const removeAllow = ctx.on("approval/request", async () => "allowed-once")
  const timedOut = await ctx.toolRegistry.execute({
    id: "b1",
    name: "bash",
    arguments: JSON.stringify({
      command: "sleep 5",
      description: "timeout test",
      timeout_ms: 80,
    }),
  }, { cwd: wsDir })
  if (!timedOut.isError || !timedOut.text.includes("timed out")) {
    throw new Error(`bash timeout did not trigger: ${JSON.stringify(timedOut)}`)
  }

  // Non-zero exit with > 10 KiB output must keep BOTH first error line and trailing summary (not 4KB tail only)
  const failedLong = await ctx.toolRegistry.execute({
    id: "b-fail-headtail",
    name: "bash",
    arguments: JSON.stringify({
      command: `${JSON.stringify(process.execPath)} -e 'console.log("FIRST_ROOT_CAUSE_ERROR"); for (let i = 0; i < 300; i++) console.log("pad_line_" + i + "_" + "x".repeat(40)); console.log("FINAL_SUMMARY_LINE"); process.exit(1)'`,
      description: "non-zero exit output preservation",
    }),
  }, { cwd: wsDir })
  assert.equal(failedLong.isError, true)
  assert.ok(failedLong.text.includes("FIRST_ROOT_CAUSE_ERROR"), "non-zero exit must preserve initial error output")
  assert.ok(failedLong.text.includes("FINAL_SUMMARY_LINE"), "non-zero exit must preserve trailing summary")

  // Very large (> 64 KiB) output must preserve head + tail and spill complete output to a readable log file
  const hugeOut = await ctx.toolRegistry.execute({
    id: "b-huge-spill",
    name: "bash",
    arguments: JSON.stringify({
      command: `${JSON.stringify(process.execPath)} -e 'console.log("HUGE_HEAD_MARKER"); for (let i = 0; i < 600; i++) console.log("row_" + i + "_" + "a".repeat(60)); console.log("HUGE_MIDDLE_NEEDLE"); for (let i = 0; i < 900; i++) console.log("row2_" + i + "_" + "b".repeat(60)); console.log("HUGE_TAIL_MARKER")'`,
      description: "large output head/tail spill test",
    }),
  }, { cwd: wsDir })
  removeAllow()
  assert.equal(hugeOut.isError, false)
  assert.ok(hugeOut.text.includes("HUGE_HEAD_MARKER"), "large output must keep head")
  assert.ok(hugeOut.text.includes("HUGE_TAIL_MARKER"), "large output must keep tail")
  assert.ok(!hugeOut.text.includes("HUGE_MIDDLE_NEEDLE"), "middle should be omitted from inline response")
  const spillMatch = hugeOut.text.match(/saved to (\S+)/)
  assert.ok(spillMatch?.[1], `large output must report saved spill path, got:\n${hugeOut.text.slice(16000, 17000)}`)
  const spilled = await readFile(spillMatch[1], "utf8")
  assert.ok(spilled.includes("HUGE_MIDDLE_NEEDLE"), "spilled file must contain omitted middle output")
  await rm(spillMatch[1], { force: true })

  // 7b. bash persists working directory across foreground calls, preserves exact output,
  //     falls back gracefully when the persisted dir is deleted, and isolates across sessions
  const subDir = join(wsDir, "sub", "nested")
  await mkdir(subDir, { recursive: true })
  const removeAllowCwd = ctx.on("approval/request", async () => "allowed-once")
  const cdRes = await ctx.toolRegistry.execute({
    id: "b-cwd-1",
    name: "bash",
    arguments: JSON.stringify({
      command: "cd sub/nested && printf 'in-sub'",
      description: "cd into nested subdir",
    }),
  }, { cwd: wsDir })
  assert.equal(cdRes.isError, false)
  assert.equal(cdRes.text, "in-sub", "cwd sentinel must not leak into output or add trailing newlines")

  const pwdRes = await ctx.toolRegistry.execute({
    id: "b-cwd-2",
    name: "bash",
    arguments: JSON.stringify({
      command: "pwd -P",
      description: "verify persisted cwd",
    }),
  }, { cwd: wsDir })
  assert.equal(pwdRes.isError, false)
  assert.ok(
    pwdRes.text.trim().endsWith("/sub/nested"),
    `expected persisted cwd ending in /sub/nested, got: ${JSON.stringify(pwdRes.text)}`,
  )

  const badCd = await ctx.toolRegistry.execute({
    id: "b-cwd-bad",
    name: "bash",
    arguments: JSON.stringify({
      command: "cd /definitely-does-not-exist-mini-harness",
      description: "failed cd should preserve prior cwd",
    }),
  }, { cwd: wsDir })
  assert.equal(badCd.isError, true)
  const stillSub = await ctx.toolRegistry.execute({
    id: "b-cwd-3",
    name: "bash",
    arguments: JSON.stringify({
      command: "pwd -P",
      description: "verify cwd unchanged after failed cd",
    }),
  }, { cwd: wsDir })
  assert.ok(stillSub.text.trim().endsWith("/sub/nested"))

  // Deleting the persisted subdir must gracefully fall back to base workspace cwd
  await rm(subDir, { recursive: true, force: true })
  const fallbackPwd = await ctx.toolRegistry.execute({
    id: "b-cwd-fallback",
    name: "bash",
    arguments: JSON.stringify({
      command: "pwd -P",
      description: "verify fallback after persisted dir deleted",
    }),
  }, { cwd: wsDir })
  removeAllowCwd()
  assert.equal(fallbackPwd.isError, false, `deleted persisted dir should fall back cleanly: ${fallbackPwd.text}`)
  assert.ok(!fallbackPwd.text.trim().endsWith("/sub/nested"))

  // Session isolation: cd in session-A must not leak into session-B
  const isoDir = join(wsDir, "iso-a")
  await mkdir(isoDir, { recursive: true })
  let activeSid = "session-A"
  const sessionBash = createBashTool(undefined, () => ({
    sessionId: activeSid,
    status: "running",
    inject() {},
    followup() {},
  }))
  await sessionBash.execute({ command: "cd iso-a", description: "cd in session A" }, undefined, wsDir)
  const pwdA = String(await sessionBash.execute({ command: "pwd -P", description: "pwd A" }, undefined, wsDir)).trim()
  assert.ok(pwdA.endsWith("/iso-a"), `session A should stay in iso-a, got ${pwdA}`)
  activeSid = "session-B"
  const pwdB = String(await sessionBash.execute({ command: "pwd -P", description: "pwd B" }, undefined, wsDir)).trim()
  assert.ok(!pwdB.endsWith("/iso-a"), `session B must remain isolated from session A cwd, got ${pwdB}`)

  // 8. .gitignore awareness in JS fallback (root + nested + !negation + anchored + dir-only + subdir ancestor rules)
  const giDir = await mkdtemp(join(tmpdir(), "mini-agent-gitignore-"))
  try {
    await mkdir(join(giDir, ".next"), { recursive: true })
    await mkdir(join(giDir, ".venv/lib"), { recursive: true })
    await mkdir(join(giDir, "cache"), { recursive: true })
    await mkdir(join(giDir, "src/generated"), { recursive: true })

    await writeFile(
      join(giDir, ".gitignore"),
      [
        "# Build & env artifacts",
        ".next/",
        ".venv/",
        "*.log",
        "!important.log",
        "/root-only.txt",
        "cache/",
        "",
      ].join("\n"),
      "utf8",
    )
    await writeFile(join(giDir, "src/.gitignore"), "generated/*.ts\n", "utf8")

    await writeFile(join(giDir, ".next/bundle.ts"), "const NEEDLE = 'ignored-next'\n", "utf8")
    await writeFile(join(giDir, ".venv/lib/mod.ts"), "const NEEDLE = 'ignored-venv'\n", "utf8")
    await writeFile(join(giDir, "debug.log"), "NEEDLE in ignored log\n", "utf8")
    await writeFile(join(giDir, "important.log"), "NEEDLE in negated log\n", "utf8")
    await writeFile(join(giDir, "root-only.txt"), "NEEDLE in root-only\n", "utf8")
    await writeFile(join(giDir, "src/root-only.txt"), "NEEDLE in nested non-ignored\n", "utf8")
    await writeFile(join(giDir, "cache/item.ts"), "NEEDLE in ignored cache dir\n", "utf8")
    await writeFile(join(giDir, "src/cache"), "NEEDLE in regular file named cache\n", "utf8")
    await writeFile(join(giDir, "src/app.ts"), "const NEEDLE = 'real-source'\n", "utf8")
    await writeFile(join(giDir, "src/sub.log"), "NEEDLE in nested log ignored by root\n", "utf8")
    await writeFile(join(giDir, "src/generated/auto.ts"), "const NEEDLE = 'nested-ignored'\n", "utf8")

    const jsGlob = createGlobTool({ ripgrepBin: false })
    const jsGrep = createGrepTool({ ripgrepBin: false })

    const globAll = String(await jsGlob.execute({ pattern: "**/*" }, undefined, giDir))
    assert.ok(globAll.includes("src/app.ts"), "real source file must be matched")
    assert.ok(globAll.includes("important.log"), "!important.log negation must un-ignore file")
    assert.ok(globAll.includes("src/root-only.txt"), "anchored /root-only.txt must not ignore nested file")
    assert.ok(globAll.includes("src/cache"), "dir-only cache/ must not ignore regular file")
    assert.ok(!globAll.includes(".next/"), ".next/ must be ignored")
    assert.ok(!globAll.includes(".venv/"), ".venv/ must be ignored")
    assert.ok(!globAll.includes("debug.log"), "*.log must be ignored")
    assert.ok(!globAll.split("\n").includes("root-only.txt"), "anchored /root-only.txt must be ignored at root")
    assert.ok(!globAll.includes("cache/item.ts"), "cache/ directory must be ignored")
    assert.ok(!globAll.includes("src/sub.log"), "root *.log must apply in subdirectories")
    assert.ok(!globAll.includes("src/generated/auto.ts"), "nested src/.gitignore must ignore generated/*.ts")

    const grepRoot = String(await jsGrep.execute({ pattern: "NEEDLE" }, undefined, giDir))
    assert.ok(grepRoot.includes("src/app.ts:1:"))
    assert.ok(grepRoot.includes("important.log:1:"))
    assert.ok(grepRoot.includes("src/root-only.txt:1:"))
    assert.ok(grepRoot.includes("src/cache:1:"))
    assert.ok(!grepRoot.includes(".next/"))
    assert.ok(!grepRoot.includes("debug.log"))
    assert.ok(!grepRoot.includes("src/generated/auto.ts"))

    // Searching inside a subdirectory must still inherit root .gitignore rules
    const grepSub = String(await jsGrep.execute({ pattern: "NEEDLE", path: "src" }, undefined, giDir))
    assert.ok(grepSub.includes("src/app.ts:1:"))
    assert.ok(!grepSub.includes("src/sub.log"), "subdir search must inherit root .gitignore *.log")
    assert.ok(!grepSub.includes("src/generated/auto.ts"), "subdir search must apply src/.gitignore")

    // 9. Ripgrep fast-path (mock rg executable) + -- flag safety + graceful fallback on exit code 2
    const fakeRg = join(giDir, "fake-rg.mjs")
    const argsLog = join(giDir, "rg-args.json")
    await writeFile(
      fakeRg,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs"`,
        `const args = process.argv.slice(2)`,
        `if (args.includes("--version")) { console.log("ripgrep 14.1.0"); process.exit(0) }`,
        `writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args))`,
        `if (args.includes("--files")) { console.log("src/app.ts\\nsrc/other.md"); process.exit(0) }`,
        `const dashIdx = args.indexOf("--")`,
        `const pat = dashIdx >= 0 ? args[dashIdx + 1] : ""`,
        `if (pat === "NO_MATCH_SENTINEL") process.exit(1)`,
        `if (pat === "FORCE_FALLBACK") process.exit(2)`,
        `console.log("src/app.ts:1:const NEEDLE = 'from-rg'")`,
        `process.exit(0)`,
      ].join("\n"),
      "utf8",
    )
    await chmod(fakeRg, 0o755)

    const rgGlob = createGlobTool({ ripgrepBin: fakeRg })
    const rgGrep = createGrepTool({ ripgrepBin: fakeRg })

    const rgGlobOut = String(await rgGlob.execute({ pattern: "**/*.ts" }, undefined, giDir))
    assert.equal(rgGlobOut, "src/app.ts", "rg glob must filter --files output with compileGlob")

    const rgGrepOut = String(await rgGrep.execute({ pattern: "-flag-like" }, undefined, giDir))
    assert.equal(rgGrepOut, "src/app.ts:1: const NEEDLE = 'from-rg'")
    const recordedArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[]
    assert.ok(recordedArgs.includes("--no-require-git"), "rg must pass --no-require-git for non-git workspaces")
    const sepIdx = recordedArgs.indexOf("--")
    assert.ok(sepIdx >= 0 && recordedArgs[sepIdx + 1] === "-flag-like", "rg must isolate pattern after --")

    const rgNoMatch = String(await rgGrep.execute({ pattern: "NO_MATCH_SENTINEL" }, undefined, giDir))
    assert.equal(rgNoMatch, "No matches found.", "rg exit code 1 must return No matches found.")

    // Exit code 2 must gracefully fall back to pure-JS search
    await writeFile(join(giDir, "src/app.ts"), "const FORCE_FALLBACK = true\n", "utf8")
    const rgFallback = String(await rgGrep.execute({ pattern: "FORCE_FALLBACK" }, undefined, giDir))
    assert.ok(rgFallback.includes("src/app.ts:1: const FORCE_FALLBACK = true"), "rg exit code 2 must fall back to JS grep")
  } finally {
    await rm(giDir, { recursive: true, force: true })
  }

  await ctx.fiber.dispose()
  console.log("tools, security guard, approval abort, and jobs acceptance passed")
} finally {
  await rm(wsDir, { recursive: true, force: true })
  await rm(outsideDir, { recursive: true, force: true })
}
