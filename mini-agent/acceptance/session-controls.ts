import "./isolated-home.js"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { WorkspaceRegistry } from "../core/workspace.js"
import { llmPlugin } from "../llm/service.js"
import { Session } from "../session/session.js"
import { SessionStore } from "../session/store.js"
import { SubagentService } from "../subagents/service.js"
import { saveApprovalMode } from "../tools/permission-rules.js"
import { matchSlashCommands } from "../tui/commands.js"
import type { AssistantReply, Message } from "../types.js"

const ws = await mkdtemp(join(tmpdir(), "mini-agent-session-controls-"))

try {
  // 1. Slash command autocomplete includes /clear, /compact, /undo
  const allCommands = matchSlashCommands("/").map((c) => c.name)
  assert.ok(allCommands.includes("/clear"))
  assert.ok(allCommands.includes("/compact"))
  assert.ok(allCommands.includes("/undo"))

  saveApprovalMode("default")

  const existingFile = join(ws, "existing.ts")
  const initialBytes = "export const version = 1\r\n"
  await writeFile(existingFile, initialBytes, "utf8")

  const ctx = new Context()
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(llmPlugin)
  await ctx.plugin(SubagentService)

  type ScriptedHandler = (
    messages: Message[],
    tools: { function: { name: string } }[],
    system?: string,
  ) => Promise<AssistantReply>
  const queue: ScriptedHandler[] = []
  let lastSummarySystemPrompt = ""

  ctx.llm.registerAdapter("controls-test", {
    model: "controls-model",
    contextWindow: 64_000,
    async call(messages, tools, _signal, system): Promise<AssistantReply> {
      // Summary call has empty tools array and SUMMARY_SYSTEM_PROMPT
      if (tools.length === 0 && system?.includes("summarize conversation history")) {
        lastSummarySystemPrompt = system
        return {
          role: "assistant",
          text: "Summary preserving ALPHA_KEY and beta decisions.",
          finishReason: "stop",
        }
      }
      const next = queue.shift()
      if (!next) throw new Error("Unexpected LLM call with empty queue")
      return next(messages, tools, system)
    },
  })

  const runtime = await installAgentRuntime(ctx, { provider: "controls-test" })
  const root = runtime.context

  // Auto-approve write/edit/delegate in test
  root.on("approval/request", async () => "allowed-once")

  const session = root.sessions.create({ cwd: ws, name: "Controls Test" })
  root.sessions.select(session.sessionId)

  // 2. Empty session guards
  const emptyUndo = await root.agent.undoLastTurn()
  assert.deepEqual(emptyUndo, { undone: false, reason: "empty" })
  const emptyCompact = await root.agent.compactNow()
  assert.deepEqual(emptyCompact, { compacted: false, reason: "empty" })

  // 3. Turn 1: double-edit existing.ts + create nested/sub/created.ts -> /undo restores exact baseline
  const nestedCreated = join(ws, "nested", "sub", "created.ts")
  queue.push(
    async () => ({
      role: "assistant",
      text: "",
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call-read-1",
          name: "read",
          arguments: JSON.stringify({ path: "existing.ts" }),
        },
        {
          id: "call-edit-1",
          name: "edit",
          arguments: JSON.stringify({
            path: "existing.ts",
            oldText: "version = 1",
            newText: "version = 2",
          }),
        },
        {
          id: "call-write-new",
          name: "write",
          arguments: JSON.stringify({
            path: "nested/sub/created.ts",
            content: "export const created = true\n",
          }),
        },
      ],
    }),
    async () => ({
      role: "assistant",
      text: "",
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call-edit-2",
          name: "edit",
          arguments: JSON.stringify({
            path: "existing.ts",
            oldText: "version = 2",
            newText: "version = 3",
          }),
        },
      ],
    }),
    async () => ({
      role: "assistant",
      text: "Updated existing.ts to v3 and created nested file.",
      finishReason: "stop",
    }),
  )

  await root.agent.run({ userText: "Bump version twice and add nested file" })
  assert.equal(await readFile(existingFile, "utf8"), "export const version = 3\r\n")
  assert.equal(existsSync(nestedCreated), true)
  assert.ok(session.messages().length > 0)

  const undo1 = await root.agent.undoLastTurn()
  assert.equal(undo1.undone, true)
  if (undo1.undone) {
    assert.equal(undo1.turn, 1)
    assert.equal(undo1.userPrompt, "Bump version twice and add nested file")
    assert.deepEqual(
      [...undo1.restoredFiles].sort(),
      ["existing.ts", join("nested", "sub", "created.ts")].sort(),
    )
  }
  assert.equal(
    await readFile(existingFile, "utf8"),
    initialBytes,
    "existing.ts must revert all the way back to pre-turn v1 with CRLF intact",
  )
  assert.equal(existsSync(nestedCreated), false, "newly created file must be removed")
  assert.equal(existsSync(join(ws, "nested")), false, "empty created ancestor dirs must be cleaned up")
  assert.equal(session.messages().length, 0, "undone turn must vanish from visible messages")
  assert.equal(session.toolCallPairs().complete, true)

  // Verify JSONL restore preserves undo projection
  const storeReloaded = new SessionStore(session.filePath!)
  const restoredSession = Session.restore(storeReloaded, await storeReloaded.load())
  await storeReloaded.close()
  assert.equal(restoredSession.messages().length, 0)

  // 4. Turn 2: Subagent (delegate) modifies files -> parent /undo reverts child mutations too
  const childCreated = join(ws, "child-note.txt")
  queue.push(
    // Parent calls delegate
    async () => ({
      role: "assistant",
      text: "",
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call-delegate-1",
          name: "delegate",
          arguments: JSON.stringify({
            name: "FileWorker",
            prompt: "Modify existing.ts and write child-note.txt",
          }),
        },
      ],
    }),
    // Child step 1: edit + write
    async () => ({
      role: "assistant",
      text: "",
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "child-read-1",
          name: "read",
          arguments: JSON.stringify({ path: "existing.ts" }),
        },
        {
          id: "child-edit-1",
          name: "edit",
          arguments: JSON.stringify({
            path: "existing.ts",
            oldText: "version = 1",
            newText: "version = 99",
          }),
        },
        {
          id: "child-write-1",
          name: "write",
          arguments: JSON.stringify({
            path: "child-note.txt",
            content: "written by subagent\n",
          }),
        },
      ],
    }),
    // Child step 2: finish
    async () => ({
      role: "assistant",
      text: "Subagent finished edits.",
      finishReason: "stop",
    }),
    // Parent step 2: finish
    async () => ({
      role: "assistant",
      text: "Delegated edits completed.",
      finishReason: "stop",
    }),
  )

  await root.agent.run({ userText: "Delegate file changes" })
  assert.equal(await readFile(existingFile, "utf8"), "export const version = 99\r\n")
  assert.equal(existsSync(childCreated), true)
  assert.equal(session.activeEntries().filter((e) => e.type === "subagent/catalog").length, 1)

  const undo2 = await root.agent.undoLastTurn()
  assert.equal(undo2.undone, true)
  assert.equal(await readFile(existingFile, "utf8"), initialBytes)
  assert.equal(existsSync(childCreated), false)
  assert.equal(session.messages().length, 0)
  assert.equal(session.activeEntries().filter((e) => e.type === "subagent/catalog").length, 0)

  // 5. Multi-turn chat + sequential undo + manual /compact with focus + post-compact undo guard
  queue.push(
    async () => ({ role: "assistant", text: "Reply ALPHA_KEY", finishReason: "stop" }),
    async () => ({ role: "assistant", text: "Reply BETA", finishReason: "stop" }),
    async () => ({ role: "assistant", text: "Reply GAMMA", finishReason: "stop" }),
  )
  await root.agent.run({ userText: "Ask alpha" })
  await root.agent.run({ userText: "Ask beta" })
  await root.agent.run({ userText: "Ask gamma" })
  assert.equal(session.messages().length, 6)

  // Undo gamma turn only
  const undoGamma = await root.agent.undoLastTurn()
  assert.equal(undoGamma.undone, true)
  assert.equal(session.messages().length, 4)
  assert.equal(session.lastAssistantText(), "Reply BETA")

  // Manual /compact even though token usage is far below auto-compaction threshold
  const compactRes = await root.agent.compactNow({ focus: "Keep ALPHA_KEY verbatim" })
  assert.equal(compactRes.compacted, true)
  if (compactRes.compacted) {
    assert.equal(compactRes.beforeMessages, 4)
    assert.equal(compactRes.afterMessages, 1)
  }
  assert.ok(lastSummarySystemPrompt.includes("Keep ALPHA_KEY verbatim"))
  assert.equal(session.messages().length, 1)
  const summaryMsg = session.messages()[0]
  assert.ok(summaryMsg?.role === "user" && summaryMsg.text.includes("<compacted-summary>"))

  // Re-compacting immediately with no new messages is a no-op
  const redundantCompact = await root.agent.compactNow()
  assert.deepEqual(redundantCompact, { compacted: false, reason: "already-compacted" })

  // Undoing across a compacted summary boundary is safely blocked
  const blockedUndo = await root.agent.undoLastTurn()
  assert.deepEqual(blockedUndo, { undone: false, reason: "compacted" })

  // A new turn AFTER compaction CAN be undone without losing the compacted summary!
  queue.push(async () => ({ role: "assistant", text: "Reply DELTA", finishReason: "stop" }))
  await root.agent.run({ userText: "Ask delta" })
  assert.equal(session.messages().length, 3)

  const undoDelta = await root.agent.undoLastTurn()
  assert.equal(undoDelta.undone, true)
  assert.equal(session.messages().length, 1)
  const keptSummary = session.messages()[0]
  assert.ok(keptSummary?.role === "user" && keptSummary.text.includes("ALPHA_KEY"))

  // 6. /clear behavior: creating & selecting a new session in the same workspace starts blank
  const freshSession = root.sessions.create({ cwd: ws })
  root.sessions.select(freshSession.sessionId)
  assert.notEqual(root.agent.session.sessionId, session.sessionId)
  assert.equal(root.agent.session.cwd, ws)
  assert.equal(root.agent.session.messages().length, 0)

  await ctx.subagents.close()
  await runtime.dispose()
  await ctx.fiber.dispose()
} finally {
  await rm(ws, { recursive: true, force: true })
}
