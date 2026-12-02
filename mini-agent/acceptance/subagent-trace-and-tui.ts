import "./isolated-home.js"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { llmPlugin } from "../llm/service.js"
import { SubagentService } from "../subagents/service.js"
import type { SubagentTraceSnapshot } from "../subagents/types.js"
import { TuiRenderer } from "../tui/renderer.js"
import { TuiState } from "../tui/state.js"
import { createTuiTheme } from "../tui/theme.js"
import type { AssistantReply } from "../types.js"

const wsDir = await mkdtemp(join(tmpdir(), "mini-agent-subagent-trace-"))

try {
  await writeFile(
    join(wsDir, "notes.txt"),
    ["line1", "line2", "line3", "line4", "line5", "line6"].join("\n"),
    "utf8",
  )

  const ctx = new Context()
  await ctx.plugin(llmPlugin)

  let callCount = 0
  ctx.llm.registerAdapter("trace-test", {
    model: "trace-model",
    async call(messages, tools): Promise<AssistantReply> {
      callCount += 1
      const isParent = tools.some((t) => t.function.name === "delegate")
      if (isParent) {
        if (callCount === 1) {
          return {
            role: "assistant",
            text: "Delegating inspection.",
            toolCalls: [{
              id: "call-delegate-1",
              name: "delegate",
              arguments: JSON.stringify({
                name: "Notes Inspector",
                prompt: "Read notes.txt and summarize",
              }),
            }],
            finishReason: "tool_calls",
          }
        }
        return { role: "assistant", text: "Parent done.", finishReason: "stop" }
      }

      // Child agent: step 1 calls read(notes.txt), step 2 returns summary
      const hasToolResult = messages.some((m) => m.role === "tool")
      if (!hasToolResult) {
        return {
          role: "assistant",
          text: "Reading notes.txt now.",
          toolCalls: [{
            id: "child-read-1",
            name: "read",
            arguments: JSON.stringify({ path: "notes.txt" }),
          }],
          finishReason: "tool_calls",
        }
      }
      return { role: "assistant", text: "notes.txt has 6 lines.", finishReason: "stop" }
    },
  })

  await ctx.plugin(SubagentService)
  const runtime = await installAgentRuntime(ctx, { provider: "trace-test" })
  const rctx = runtime.context

  const updates: SubagentTraceSnapshot[] = []
  ctx.on("subagent/update", (snapshot) => {
    updates.push(snapshot)
  })

  const parentSession = rctx.sessions.create({ cwd: wsDir, name: "parent-trace" })
  rctx.sessions.select(parentSession.sessionId)

  const result = await rctx.agent.run({ userText: "Inspect notes via subagent" })
  assert.equal(result.reason.kind, "completed")

  // 1. Verify catalog persists toolCallId and live updates fired from running -> completed
  const catalogEntry = parentSession.entries().find((e) => e.type === "subagent/catalog")
  assert.ok(catalogEntry && catalogEntry.type === "subagent/catalog")
  assert.equal(catalogEntry.data.toolCallId, "call-delegate-1")
  assert.equal(catalogEntry.data.name, "Notes Inspector")

  assert.ok(updates.length >= 3, `expected >= 3 live subagent updates, got ${updates.length}`)
  assert.equal(updates[0]?.status, "running")
  assert.equal(updates[0]?.toolCallId, "call-delegate-1")
  const finalUpdate = updates.at(-1)!
  assert.equal(finalUpdate.status, "completed")
  assert.equal(finalUpdate.childSessionId, catalogEntry.data.childSessionId)
  assert.ok(
    finalUpdate.messages.some((m) => m.role === "assistant" && m.text.includes("notes.txt has 6 lines.")),
    "final trace snapshot should include child assistant reply",
  )

  // 2. Verify historical replay via openSubagent returns the same child messages
  const reopenedChild = await rctx.sessions.openSubagent(
    parentSession.sessionId,
    catalogEntry.data.childSessionId,
  )
  assert.ok(
    reopenedChild.messages().some((m) => m.role === "tool" && m.toolCallId === "child-read-1"),
    "reopened child session should retain nested tool result",
  )

  // 3. Verify TuiRenderer collapsed & expanded rendering (live + completed + truncation)
  const state = new TuiState()
  state.sync(parentSession.messages(), parentSession.entries())
  let frame = ""
  const renderer = new TuiRenderer((chunk) => { frame = chunk }, createTuiTheme(false), () => 40, () => 90)

  // Running live update while collapsed
  state.setSubagentTrace("call-delegate-1", {
    parentSessionId: parentSession.sessionId,
    childSessionId: catalogEntry.data.childSessionId,
    toolCallId: "call-delegate-1",
    name: "Notes Inspector",
    status: "running",
    messages: [
      { role: "user", text: "Read notes.txt and summarize" },
      {
        role: "assistant",
        text: "Reading notes.txt now.",
        toolCalls: [{ id: "child-read-1", name: "read", arguments: JSON.stringify({ path: "notes.txt" }) }],
      },
    ],
    pendingText: "",
    startedToolIds: ["child-read-1"],
  })
  renderer.render(state)
  assert.ok(frame.includes("● subagent: Notes Inspector [running · 1 tool · read]"), frame)
  assert.ok(!frame.includes("Reading notes.txt now."), "collapsed subagent must not show nested body")

  // Expand & switch to final completed trace -> cache invalidates and shows full nested trace + preview truncation
  state.toggleTool("call-delegate-1")
  state.setSubagentTrace("call-delegate-1", finalUpdate)
  renderer.render(state)
  assert.ok(frame.includes("● subagent: Notes Inspector [done · 1 tool]"), frame)
  assert.ok(frame.includes("│ task: Read notes.txt and summarize"), frame)
  assert.ok(frame.includes(`│ session: ${catalogEntry.data.childSessionId}`), frame)
  assert.ok(frame.includes("│   Reading notes.txt now."), frame)
  assert.ok(frame.includes("│ • read [done] notes.txt"), frame)
  assert.ok(frame.includes("… (+2 more lines)"), "long nested tool output should show concise preview")
  assert.ok(frame.includes("│   notes.txt has 6 lines."), frame)

  await runtime.dispose()
  await ctx.fiber.dispose()
  console.log("subagent trace and TUI expansion acceptance passed")
} finally {
  await rm(wsDir, { recursive: true, force: true })
}
