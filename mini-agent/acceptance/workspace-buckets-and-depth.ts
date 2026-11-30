import "./isolated-home.js"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { WorkspaceRegistry } from "../core/workspace.js"
import { llmPlugin } from "../llm/service.js"
import { Session } from "../session/session.js"
import { SessionStore } from "../session/store.js"
import {
  sessionPath,
  workspaceBucket,
  workspaceSessionPath,
} from "../session/storage-path.js"
import { SubagentService } from "../subagents/service.js"
import type { AssistantReply } from "../types.js"

const wsA = await mkdtemp(join(tmpdir(), "mini-agent-proj-a-"))
const wsB = await mkdtemp(join(tmpdir(), "mini-agent-proj-b-"))

try {
  // 1. Legacy flat session file still discovered alongside per-project bucket folders
  const legacyStore = new SessionStore(sessionPath("legacy-flat-1"))
  const legacySession = new Session(legacyStore, { sessionId: "legacy-flat-1", sessionName: "Legacy" })
  legacySession.bindCwd(wsA)
  await legacySession.append({
    type: "user/message",
    data: { role: "user", text: "from legacy" },
    surfaceOp: "append",
  })
  await legacyStore.close()

  const ctx = new Context()
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(llmPlugin)
  await ctx.plugin(SubagentService) // default maxDepth = 1
  assert.equal(ctx.subagents.maxDepth, 1)

  // WorkspaceRegistry.remove unregisters bookmark without deleting folder on disk
  ctx.workspaceRegistry.create(wsA, "proj-a")
  ctx.workspaceRegistry.create(wsB, "proj-b")
  assert.equal(ctx.workspaceRegistry.remove(wsB), true)
  assert.equal(ctx.workspaceRegistry.list().some((w) => w.path === wsB), false)
  assert.equal(existsSync(wsB), true, "removing workspace must never delete the directory on disk")

  let childToolNames: string[] = []
  let childSystemPrompt = ""
  ctx.llm.registerAdapter("depth-test", {
    model: "depth-model",
    async call(_messages, tools, _signal, system): Promise<AssistantReply> {
      childToolNames = tools.map((t) => t.function.name)
      childSystemPrompt = system ?? ""
      return { role: "assistant", text: "done", finishReason: "stop" }
    },
  })

  const runtime = await installAgentRuntime(ctx, { provider: "depth-test" })
  const rootCtx = runtime.context

  // Root agent HAS delegate tool
  assert.ok(
    rootCtx.toolRegistry.schemas().some((s) => s.function.name === "delegate"),
    "root agent should have delegate tool",
  )

  // New sessions are stored under sessions/<project-bucket>/<id>.jsonl
  const sessionA = rootCtx.sessions.create({ cwd: wsA, name: "Project A" })
  const sessionB = rootCtx.sessions.create({ cwd: wsB, name: "Project B" })
  // Lazy persistence: file must NOT exist before first event
  const expectedPathA = workspaceSessionPath(wsA, sessionA.sessionId)
  const expectedPathB = workspaceSessionPath(wsB, sessionB.sessionId)
  assert.equal(existsSync(expectedPathA), false, "empty session should stay lazy")

  await sessionA.append({
    type: "user/message",
    data: { role: "user", text: "hello A" },
    surfaceOp: "append",
  })
  await sessionB.append({
    type: "user/message",
    data: { role: "user", text: "hello B" },
    surfaceOp: "append",
  })

  assert.equal(existsSync(expectedPathA), true, "session A should persist in its workspace bucket")
  assert.equal(existsSync(expectedPathB), true, "session B should persist in its workspace bucket")
  assert.notEqual(dirname(expectedPathA), dirname(expectedPathB))
  assert.ok(expectedPathA.includes(workspaceBucket(wsA)))

  // Catalog discovers both new bucketed sessions and legacy flat session for wsA
  const listA = await rootCtx.sessions.list(wsA)
  assert.ok(listA.some((s) => s.id === sessionA.sessionId))
  assert.ok(listA.some((s) => s.id === "legacy-flat-1"))
  assert.ok(!listA.some((s) => s.id === sessionB.sessionId))

  // Depth-1 child must NOT see delegate tool or delegate prompt guidance, and cannot delegate further
  rootCtx.sessions.select(sessionA.sessionId)
  let nestedError: unknown
  const run = await ctx.subagents.start(rootCtx, {
    prompt: "inspect",
    name: "Worker",
    async setup(child) {
      // Attempting depth-2 delegation from a depth-1 child is rejected after child session exists;
      // verify tool list directly too.
      assert.ok(
        !child.toolRegistry.schemas().some((s) => s.function.name === "delegate"),
        "depth-1 child should not have delegate tool registered",
      )
    },
  })
  const result = await run.result
  assert.equal(result.stopReason, "completed")
  assert.ok(!childToolNames.includes("delegate"), "delegate tool should be hidden from depth-1 child LLM")
  assert.ok(!childSystemPrompt.includes("Use delegate"), "subagent guidance should be hidden from depth-1 child")

  // Verify hard depth guard still rejects depth > 1 directly
  const depthOneSession = rootCtx.sessions.create({
    cwd: wsA,
    name: "Fake depth 1",
    lineage: { parentSession: sessionA.sessionId, delegationDepth: 1 },
  })
  rootCtx.sessions.select(depthOneSession.sessionId)
  try {
    await ctx.subagents.start(rootCtx, { prompt: "too deep" })
  } catch (error) {
    nestedError = error
  }
  assert.match(String(nestedError), /exceeds max depth 1/)

  await runtime.dispose()
  await ctx.fiber.dispose()
  console.log("workspace buckets and 1-level subagent depth acceptance passed")
} finally {
  await rm(wsA, { recursive: true, force: true })
  await rm(wsB, { recursive: true, force: true })
}
