import "./isolated-home.js"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { JobService } from "../jobs/service.js"
import { PromptService } from "../prompt/service.js"
import { approvalPlugin } from "../tools/approval.js"
import { basicToolsPlugin } from "../tools/basic.js"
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

  // 7. bash foreground timeout works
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
  removeAllow()
  if (!timedOut.isError || !timedOut.text.includes("timed out")) {
    throw new Error(`bash timeout did not trigger: ${JSON.stringify(timedOut)}`)
  }

  await ctx.fiber.dispose()
  console.log("tools, security guard, approval abort, and jobs acceptance passed")
} finally {
  await rm(wsDir, { recursive: true, force: true })
  await rm(outsideDir, { recursive: true, force: true })
}
