import "./isolated-home.js"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { ProviderConfigService } from "../llm/providers.js"
import { llmPlugin } from "../llm/service.js"
import { PromptService } from "../prompt/service.js"
import { approvalPlugin } from "../tools/approval.js"
import { createLlmAutoReviewer, parseAutoReviewVerdict } from "../tools/auto-reviewer.js"
import { basicToolsPlugin } from "../tools/basic.js"
import {
  addPermissionRule,
  evaluatePermissionRules,
  loadApprovalMode,
  loadPermissionRules,
  removePermissionRule,
  saveApprovalMode,
  suggestAllowRule,
} from "../tools/permission-rules.js"
import { toolPolicyPlugin } from "../tools/policy.js"
import { toolRegistryPlugin } from "../tools/registry.js"
import { workspaceGuardPlugin } from "../tools/workspace-guard.js"
import { JobService } from "../jobs/service.js"

const wsDir = await mkdtemp(join(tmpdir(), "mini-agent-l0-perm-ws-"))
const env: NodeJS.ProcessEnv = { MINI_AGENT_HOME: process.env.MINI_AGENT_HOME }

try {
  // 1. Precedence: deny > ask > allow
  const rules = {
    deny: ["bash:rm -rf *", "write:.env*"],
    ask: ["bash:git push *", "bash:git status --force"],
    allow: ["bash:git status *", "bash:rm -rf *", "write:docs/*"],
  }
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "1",
      name: "bash",
      arguments: JSON.stringify({ command: "rm -rf build" }),
      cwd: wsDir,
    })?.decision,
    "deny",
    "deny must override allow",
  )
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "2",
      name: "bash",
      arguments: JSON.stringify({ command: "echo hi && rm -rf build" }),
      cwd: wsDir,
    })?.decision,
    "deny",
    "deny must catch chained shell subcommands",
  )
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "3",
      name: "bash",
      arguments: JSON.stringify({ command: "git status --force" }),
      cwd: wsDir,
    })?.decision,
    "ask",
    "ask must override allow",
  )

  // 2. Safe bash allow matching: bare command + args match, no false prefix, no shell injection
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "4",
      name: "bash",
      arguments: JSON.stringify({ command: "git status" }),
      cwd: wsDir,
    })?.decision,
    "allow",
  )
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "5",
      name: "bash",
      arguments: JSON.stringify({ command: "git status --short" }),
      cwd: wsDir,
    })?.decision,
    "allow",
  )
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "6",
      name: "bash",
      arguments: JSON.stringify({ command: "git statusbar" }),
      cwd: wsDir,
    }),
    undefined,
    "space-star rule must not match unrelated command prefix",
  )
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "7",
      name: "bash",
      arguments: JSON.stringify({ command: "git status && whoami" }),
      cwd: wsDir,
    }),
    undefined,
    "chained shell command must NEVER bypass narrow allow rule",
  )

  // 3. Scoped file rules
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "8",
      name: "write",
      arguments: JSON.stringify({ path: ".env.local", content: "SECRET=1" }),
      cwd: wsDir,
    })?.decision,
    "deny",
  )
  assert.equal(
    evaluatePermissionRules(rules, {
      id: "9",
      name: "write",
      arguments: JSON.stringify({ path: "docs/guide.md", content: "hello" }),
      cwd: wsDir,
    })?.decision,
    "allow",
  )

  // 4. suggestAllowRule safety
  assert.equal(suggestAllowRule("bash", JSON.stringify({ command: "git status --short" })), "bash:git status *")
  assert.equal(suggestAllowRule("bash", JSON.stringify({ command: "pnpm run check" })), "bash:pnpm run check *")
  assert.equal(suggestAllowRule("edit", JSON.stringify({ path: "a.ts" })), "edit")
  assert.equal(suggestAllowRule("bash", JSON.stringify({ command: "git status && rm -rf /" })), undefined)
  assert.equal(suggestAllowRule("bash", JSON.stringify({ command: "rm -rf dist" })), undefined)
  assert.equal(suggestAllowRule("bash", JSON.stringify({ command: "sudo apt update" })), undefined)

  // 5. Persistence in settings.json coexists cleanly with ProviderConfigService
  const ctx = new Context()
  await ctx.plugin(llmPlugin)
  await ctx.plugin(ProviderConfigService, { env })
  await ctx.plugin(PromptService)
  await ctx.plugin(approvalPlugin)
  await ctx.plugin(toolRegistryPlugin)
  await ctx.plugin(workspaceGuardPlugin)
  await ctx.plugin(JobService)
  await ctx.plugin(basicToolsPlugin)
  await ctx.plugin(toolPolicyPlugin, { env })

  ctx.providers.selectProvider("deepseek")
  ctx.providers.setEffort("low")
  addPermissionRule("allow", "write:allowed.txt", env)
  addPermissionRule("deny", "write:blocked.txt", env)
  addPermissionRule("allow", "bash:echo *", env)

  // Mutating provider settings again must NOT wipe permissions in settings.json
  ctx.providers.setEffort("max")
  const loaded = loadPermissionRules(env)
  assert.deepEqual(loaded.allow, ["write:allowed.txt", "bash:echo *"])
  assert.deepEqual(loaded.deny, ["write:blocked.txt"])

  // Track whether approval prompt fires
  const asked: string[] = []
  ctx.on("approval/request", async (req) => {
    asked.push(`${req.toolName}:${req.reason}`)
    return "rejected"
  })

  // Allowed file write runs WITHOUT asking
  const resAllow = await ctx.toolRegistry.execute(
    { id: "c1", name: "write", arguments: JSON.stringify({ path: "allowed.txt", content: "ok" }) },
    { cwd: wsDir },
  )
  assert.equal(resAllow.isError, false)
  assert.equal(await readFile(join(wsDir, "allowed.txt"), "utf8"), "ok")
  assert.equal(asked.length, 0)

  // Denied file write fails WITHOUT asking
  const resDeny = await ctx.toolRegistry.execute(
    { id: "c2", name: "write", arguments: JSON.stringify({ path: "blocked.txt", content: "no" }) },
    { cwd: wsDir },
  )
  assert.equal(resDeny.isError, true)
  assert.match(resDeny.text, /Blocked by permission rule/)
  assert.equal(asked.length, 0)

  // Unmatched write triggers default L0 ask
  const resAsk = await ctx.toolRegistry.execute(
    { id: "c3", name: "write", arguments: JSON.stringify({ path: "other.txt", content: "ask" }) },
    { cwd: wsDir },
  )
  assert.equal(resAsk.isError, true)
  assert.equal(asked.length, 1)

  // Even if broad "write" is allowed, workspace-guard STILL blocks escape outside workspace!
  addPermissionRule("allow", "write", env)
  const resEscape = await ctx.toolRegistry.execute(
    { id: "c4", name: "write", arguments: JSON.stringify({ path: "../escaped.txt", content: "bad" }) },
    { cwd: wsDir },
  )
  assert.equal(resEscape.isError, true)
  assert.match(resEscape.text, /denied/i)

  // Remove rule works and preserves provider settings
  const removed = removePermissionRule("write", env)
  assert.equal(removed.removed, true)
  assert.ok(!loadPermissionRules(env).allow.includes("write"))

  // 6. Auto mode L1 parser (strict JSON + Fail-Closed on bad output)
  assert.deepEqual(
    parseAutoReviewVerdict("{\"decision\":\"allow\",\"reason\":\"Read-only git check\"}"),
    { kind: "allow" },
  )
  assert.deepEqual(
    parseAutoReviewVerdict("```json\n{\"decision\":\"ask\",\"reason\":\"Deletes files\"}\n```"),
    { kind: "ask", reason: "[Auto] Deletes files" },
  )
  assert.equal(parseAutoReviewVerdict("sure looks safe!").kind, "ask")
  assert.equal(parseAutoReviewVerdict("{\"decision\":\"yolo\"}").kind, "ask")

  // 7. Auto mode L0 -> L1 -> L2 pipeline (zero hardcoded write/edit bypass + fail-closed)
  assert.equal(loadApprovalMode(env), "default")
  saveApprovalMode("auto", env)
  assert.equal(loadApprovalMode(env), "auto")
  // Provider settings change must NOT overwrite approvalMode
  ctx.providers.setEffort("high")
  assert.equal(loadApprovalMode(env), "auto")

  const autoCtx = new Context()
  await autoCtx.plugin(llmPlugin)
  await autoCtx.plugin(PromptService)
  await autoCtx.plugin(approvalPlugin)
  await autoCtx.plugin(toolRegistryPlugin)
  await autoCtx.plugin(workspaceGuardPlugin)
  await autoCtx.plugin(JobService)
  await autoCtx.plugin(basicToolsPlugin)

  const reviewedTools: string[] = []
  let reviewMode: "allow" | "ask" | "throw" = "allow"
  const fakeReviewer = createLlmAutoReviewer(async (messages) => {
    const promptText = messages[0]?.role === "user" ? messages[0].text : ""
    const toolMatch = /Tool: (\w+)/.exec(promptText)
    reviewedTools.push(toolMatch?.[1] ?? "unknown")
    if (reviewMode === "throw") throw new Error("network timeout")
    if (reviewMode === "ask") return JSON.stringify({ decision: "ask", reason: "High-impact shell command" })
    return JSON.stringify({ decision: "allow", reason: "Safe workspace edit" })
  })
  await autoCtx.plugin(toolPolicyPlugin, {
    env,
    mode: "auto",
    rules: { deny: ["write:secret.txt"], ask: [], allow: ["bash:echo *"] },
    reviewer: fakeReviewer,
  })

  const autoAsked: string[] = []
  autoCtx.on("approval/request", async (req) => {
    autoAsked.push(`${req.toolName}:${req.reason}`)
    return "rejected"
  })

  // L0 deny still blocks before L1 runs
  const autoDeny = await autoCtx.toolRegistry.execute(
    { id: "a1", name: "write", arguments: JSON.stringify({ path: "secret.txt", content: "x" }) },
    { cwd: wsDir },
  )
  assert.equal(autoDeny.isError, true)
  assert.equal(reviewedTools.length, 0)

  // L0 allow still allows before L1 runs
  const autoL0Allow = await autoCtx.toolRegistry.execute(
    { id: "a2", name: "bash", arguments: JSON.stringify({ command: "echo ok", description: "print ok" }) },
    { cwd: wsDir },
  )
  assert.equal(autoL0Allow.isError, false, autoL0Allow.text)
  assert.equal(reviewedTools.length, 0)

  // Unmatched write goes through L1 reviewer (no hardcoded bypass!) and executes when L1 allows
  reviewMode = "allow"
  const autoWrite = await autoCtx.toolRegistry.execute(
    { id: "a3", name: "write", arguments: JSON.stringify({ path: "auto-ok.txt", content: "hi" }) },
    { cwd: wsDir },
  )
  assert.equal(autoWrite.isError, false, autoWrite.text)
  assert.deepEqual(reviewedTools, ["write"])
  assert.equal(autoAsked.length, 0)

  // Unmatched bash flagged "ask" by L1 falls back to L2 human prompt with [Auto] reason
  reviewMode = "ask"
  const autoAsk = await autoCtx.toolRegistry.execute(
    { id: "a4", name: "bash", arguments: JSON.stringify({ command: "git push origin main", description: "push main" }) },
    { cwd: wsDir },
  )
  assert.equal(autoAsk.isError, true)
  assert.equal(autoAsked.length, 1)
  assert.ok(autoAsked[0]?.includes("[Auto] High-impact shell command"), autoAsked[0] ?? "")

  // L1 error/timeout fails CLOSED to L2 human prompt
  reviewMode = "throw"
  const autoFailClosed = await autoCtx.toolRegistry.execute(
    { id: "a5", name: "bash", arguments: JSON.stringify({ command: "ls", description: "list dir" }) },
    { cwd: wsDir },
  )
  assert.equal(autoFailClosed.isError, true)
  assert.equal(autoAsked.length, 2)
  assert.ok(autoAsked[1]?.includes("Safety review failed"), autoAsked[1] ?? "")

  // 8. reviewWithFastModel forces thinking disabled even when active effort is "max"
  const originalFetch = globalThis.fetch
  let capturedBody: Record<string, unknown> | undefined
  try {
    ctx.providers.setApiKey("deepseek", "sk-test-fast-review")
    ctx.providers.selectProvider("deepseek")
    ctx.providers.setModel("deepseek-chat")
    ctx.providers.setEffort("max")
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      return new Response(JSON.stringify({
        choices: [{ message: { content: "{\"decision\":\"allow\",\"reason\":\"ok\"}" }, finish_reason: "stop" }],
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    const rawVerdict = await ctx.providers.reviewWithFastModel(
      [{ role: "user", text: "Tool: bash" }],
      "system",
    )
    assert.ok(rawVerdict.includes("allow"))
    assert.deepEqual(capturedBody?.thinking, { type: "disabled" })
    assert.equal(capturedBody?.reasoning_effort, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }

  await autoCtx.fiber.dispose()
  await ctx.fiber.dispose()
  console.log("L0 permission rules, Auto L1 fail-closed reviewer, and settings coexistence acceptance passed")
} finally {
  await rm(wsDir, { recursive: true, force: true })
}
