import "./isolated-home.js"
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { AgentPlugin } from "../agent/service.js"
import { llmPlugin } from "../llm/service.js"
import { PromptService } from "../prompt/service.js"
import { syncSystemPromptSections, systemPromptPlugin } from "../prompt/system-prompt.js"
import { Session } from "../session/session.js"
import { SessionPlugin } from "../session/service.js"
import { SessionStore } from "../session/store.js"
import { createUsageAnchoredTokenMeter } from "../session/token-meter.js"
import { approvalPlugin } from "../tools/approval.js"
import { toolRegistryPlugin } from "../tools/registry.js"
import type { AssistantReply } from "../types.js"

const wsDir = await mkdtemp(join(tmpdir(), "mini-agent-m2-ws-"))
try {
  // 1. Crash recovery: truncated JSONL trailing line + orphaned tool_calls + dangling compaction/start
  const logFile = join(wsDir, "crashed.jsonl")
  const store = new SessionStore(logFile)
  const session = new Session(store, { sessionId: "session-crash", sessionName: "Crash" })
  session.bindCwd(wsDir)
  await session.append({ type: "turn/start", data: { turn: 1 } })
  await session.append({ type: "step/start", data: { turn: 1, step: 1 } })
  await session.append({
    type: "user/message",
    data: { role: "user", text: "run tool" },
    surfaceOp: "append",
  })
  await session.append({
    type: "assistant/message",
    data: {
      role: "assistant",
      text: "",
      toolCalls: [{ id: "orphan-call-1", name: "read", arguments: "{}" }],
    },
    surfaceOp: "append",
  })
  await session.append({
    type: "compaction/start",
    data: { compactionId: "comp-dangling", turn: 1 },
  })
  await store.close()
  await appendFile(logFile, "{\"type\":\"turn/end\",\"truncated\":", "utf8")

  const store2 = new SessionStore(logFile)
  const restored = Session.restore(store2, await store2.load())
  const recovered = await restored.recoverInterruptedTurn()
  if (!recovered) throw new Error("expected crash recovery to report true")
  if (!restored.toolCallPairs().complete) {
    throw new Error("orphaned tool call was not repaired during recovery")
  }
  if (restored.interruptedActivity() !== undefined) {
    throw new Error("interrupted turn was not closed during recovery")
  }
  const compEnds = restored.entries().filter((e) => e.type === "compaction/end")
  if (compEnds.length !== 1) {
    throw new Error("dangling compaction/start was not closed during recovery")
  }
  await store2.close()

  // 2. UsageAnchoredTokenMeter: accepts lower-than-estimate provider usage + CJK weighting
  const meter = createUsageAnchoredTokenMeter()
  const cjkCost = meter.estimate({ role: "user", text: "这是一段中文测试消息用于验证估算" })
  const asciiCost = meter.estimate({ role: "user", text: "abcdefghijklmnop" })
  if (cjkCost <= asciiCost) {
    throw new Error(`expected CJK tokens (${cjkCost}) > ASCII tokens (${asciiCost})`)
  }
  const env = { provider: "p", model: "m", systemPrompt: "sys", toolsSchema: "[]" }
  const msgs = [{ role: "user" as const, text: "hello world" }]
  if (!meter.recordUsage({ envelope: env, messages: msgs, inputTokens: 5 })) {
    throw new Error("expected recordUsage to accept provider inputTokens lower than heuristic")
  }
  const measured = meter.measureDetails(msgs, env)
  if (measured.baselineKind !== "usage" || measured.totalTokens !== 5) {
    throw new Error(`unexpected anchored measurement: ${JSON.stringify(measured)}`)
  }

  // 2b. Intra-turn reasoning_content retirement:
  //     During a tool loop (ending in role="tool"), massive reasoning is on the wire (e.g. 55,981 tokens);
  //     once the turn finishes (ending in final assistant reply) or next user turn starts, retired reasoning
  //     must be deducted so idle status bar and next-turn compaction pressure are not inflated!
  const bigReasoning = "思考SVG动画轨迹与几何坐标变换 ".repeat(8_000) // ~136k chars (~42k tokens)
  const bigWriteArgs = JSON.stringify({ path: "anim.html", content: "<svg></svg>\n".repeat(2_500) }) // ~30k chars
  const inFlightStep3 = [
    { role: "user" as const, text: "Draw SVG animation" },
    {
      role: "assistant" as const,
      text: "",
      reasoning: bigReasoning,
      toolCalls: [{ id: "tc-svg", name: "write", arguments: bigWriteArgs }],
    },
    { role: "tool" as const, toolCallId: "tc-svg", text: "Created anim.html (+2500 -0)", isError: false },
  ]
  meter.recordUsage({ envelope: env, messages: inFlightStep3, inputTokens: 55_981 })
  // Mid-turn (still ending in tool): reflects full 55,981 wire usage
  const midTurnMeasured = meter.measureDetails(inFlightStep3, env)
  if (midTurnMeasured.totalTokens !== 55_981) {
    throw new Error(`mid-turn measurement should stay 55981, got ${midTurnMeasured.totalTokens}`)
  }
  // Turn completed (final assistant appended): retired reasoning is stripped immediately!
  const completedTurn = [
    ...inFlightStep3,
    { role: "assistant" as const, text: "Created anim.html.", reasoning: "brief wrap-up" },
  ]
  const idleMeasured = meter.measureDetails(completedTurn, env)
  if (idleMeasured.totalTokens > 15_000 || idleMeasured.totalTokens < 3_000) {
    throw new Error(`expected idle context tokens to drop sharply after retiring reasoning, got ${idleMeasured.totalTokens}`)
  }
  // Start of Turn 2 (new user message appended): also excludes Turn 1 reasoning (no false compaction!)
  const nextTurnStart = [
    ...completedTurn,
    { role: "user" as const, text: "hi" },
  ]
  const turn2Measured = meter.measureDetails(nextTurnStart, env)
  if (turn2Measured.totalTokens > 20_000) {
    throw new Error(`Turn 2 start still inflated by retired Turn 1 reasoning: ${turn2Measured.totalTokens}`)
  }

  // 3. AGENTS.md injected via System Prompt across sessions without fake user/message
  //    AND max-tokens strips partial toolCalls so session stays valid
  await writeFile(join(wsDir, "AGENTS.md"), "Always answer in concise bullet points.", "utf8")
  const ctx = new Context()
  await ctx.plugin(SessionPlugin)
  await ctx.plugin(PromptService)
  await ctx.plugin(llmPlugin)
  await ctx.plugin(approvalPlugin)
  await ctx.plugin(toolRegistryPlugin)

  const seenSystems: string[] = []
  let callCount = 0
  ctx.llm.registerAdapter("m2-test", {
    model: "m2-model",
    async call(_messages, _tools, _signal, system): Promise<AssistantReply> {
      seenSystems.push(system ?? "")
      callCount += 1
      if (callCount === 1) {
        return {
          role: "assistant",
          text: "truncated output",
          toolCalls: [{ id: "partial-tc", name: "read", arguments: "{\"pa" }],
          finishReason: "length",
          usage: { inputTokens: 42, cachedInputTokens: 21, outputTokens: 10, totalTokens: 52 },
        }
      }
      return { role: "assistant", text: "ok", finishReason: "stop" }
    },
  })
  await ctx.plugin(AgentPlugin, { provider: "m2-test" })
  await ctx.plugin(systemPromptPlugin)

  const s1 = ctx.sessions.create({ cwd: wsDir, name: "s1" })
  ctx.sessions.select(s1.sessionId)
  const beforeUsage = ctx.agent.contextUsage()
  if (beforeUsage.baselineKind !== "estimated" || beforeUsage.contextWindow <= 0) {
    throw new Error(`expected initial estimated contextUsage, got ${JSON.stringify(beforeUsage)}`)
  }
  const r1 = await ctx.agent.run({ userText: "first" })
  if (r1.reason.kind !== "max-tokens") throw new Error(`expected max-tokens, got ${r1.reason.kind}`)
  const afterUsage = ctx.agent.contextUsage()
  if (afterUsage.baselineKind !== "usage" || afterUsage.cacheHitRatio !== 0.5) {
    throw new Error(`expected usage-anchored contextUsage with 50% cache, got ${JSON.stringify(afterUsage)}`)
  }
  if (!s1.toolCallPairs().complete) throw new Error("max-tokens left orphaned toolCalls in session")
  if (s1.messages().filter((m) => m.role === "user").length !== 1) {
    throw new Error("AGENTS.md should not inject fake user/message into session history")
  }

  const s2 = ctx.sessions.create({ cwd: wsDir, name: "s2" })
  ctx.sessions.select(s2.sessionId)
  // Switching sessions must not inherit s1's usage anchor!
  const s2Before = ctx.agent.contextUsage()
  if (s2Before.baselineKind !== "estimated") {
    throw new Error(`switching sessions leaked prior usage anchor: ${JSON.stringify(s2Before)}`)
  }
  await ctx.agent.run({ userText: "second" })

  // Switching back to s1 (even when TUI passes explicit messages array!) must re-hydrate s1's persisted API usage anchor!
  ctx.sessions.select(s1.sessionId)
  const s1Rehydrated = ctx.agent.contextUsage(s1.messages())
  if (
    s1Rehydrated.baselineKind !== "usage" ||
    s1Rehydrated.usedTokens !== afterUsage.usedTokens
  ) {
    throw new Error(
      `expected s1 usage anchor to re-hydrate identically (${afterUsage.usedTokens}), got ${JSON.stringify(s1Rehydrated)}`,
    )
  }

  if (seenSystems.length !== 2 || !seenSystems.every((s) => s.includes("concise bullet points"))) {
    throw new Error(`AGENTS.md was not delivered to both sessions via system prompt: ${JSON.stringify(seenSystems)}`)
  }

  await ctx.sessions.close()
  await ctx.fiber.dispose()

  // Cold process restart simulation: brand-new Context restoring s1 from disk BEFORE sending any message!
  const coldCtx = new Context()
  await coldCtx.plugin(SessionPlugin)
  await coldCtx.plugin(PromptService)
  await coldCtx.plugin(llmPlugin)
  await coldCtx.plugin(approvalPlugin)
  await coldCtx.plugin(toolRegistryPlugin)
  coldCtx.llm.registerAdapter("m2-test", {
    model: "m2-model",
    async call(): Promise<AssistantReply> {
      throw new Error("cold restore must not call LLM")
    },
  })
  await coldCtx.plugin(AgentPlugin, { provider: "m2-test" })
  await coldCtx.plugin(systemPromptPlugin)
  const restoredS1 = await coldCtx.sessions.restore(s1.sessionId)
  await syncSystemPromptSections(coldCtx)
  const coldUsage = coldCtx.agent.contextUsage(restoredS1.messages())
  if (coldUsage.baselineKind !== "usage" || coldUsage.usedTokens !== afterUsage.usedTokens) {
    throw new Error(
      `cold restart before sending any message fell back to estimate: expected ${afterUsage.usedTokens}, got ${JSON.stringify(coldUsage)}`,
    )
  }
  await coldCtx.sessions.close()
  await coldCtx.fiber.dispose()

  // 4. Post-compaction anchor regression: retained pre-compaction assistant.usage.inputTokens must NOT
  //    be re-anchored onto the compacted short surface (which previously caused afterTokens === beforeTokens
  //    and immediate repeated compaction loops).
  const compCtx = new Context()
  await compCtx.plugin(SessionPlugin)
  await compCtx.plugin(PromptService)
  await compCtx.plugin(llmPlugin)
  await compCtx.plugin(approvalPlugin)
  await compCtx.plugin(toolRegistryPlugin)
  compCtx.llm.registerAdapter("comp-anchor-test", {
    model: "comp-anchor-model",
    contextWindow: 131072,
    async call(_messages, tools, _signal, system): Promise<AssistantReply> {
      if (tools.length === 0 && system?.includes("summarize conversation history")) {
        return { role: "assistant", text: "concise compacted summary", finishReason: "stop" }
      }
      return {
        role: "assistant",
        text: "post-compaction reply",
        finishReason: "stop",
        usage: { inputTokens: 25000, cachedInputTokens: 0, outputTokens: 20, totalTokens: 25020 },
      }
    },
  })
  await compCtx.plugin(AgentPlugin, {
    provider: "comp-anchor-test",
    compaction: { contextWindow: 131072, thresholdRatio: 0.8, retainRatio: 0.2 },
  })
  const compSession = compCtx.sessions.create({ cwd: wsDir, name: "comp-anchor" })
  compCtx.sessions.select(compSession.sessionId)
  for (let idx = 0; idx < 3; idx += 1) {
    await compSession.append({
      type: "user/message",
      data: { role: "user", text: `turn ${idx}: ` + "x".repeat(4000) },
      surfaceOp: "append",
    })
    await compSession.append({
      type: "assistant/message",
      data: {
        role: "assistant",
        text: `reply ${idx}: ` + "y".repeat(4000),
        usage: { inputTokens: 107039, cachedInputTokens: 100000, outputTokens: 50, totalTokens: 107089 },
      },
      surfaceOp: "append",
    })
  }
  const compEndEvents: Array<{ beforeTokens: number; afterTokens?: number }> = []
  compCtx.on("agent/compaction-end", (payload) => {
    compEndEvents.push({ beforeTokens: payload.beforeTokens, afterTokens: payload.afterTokens })
  })
  const compPlan = compSession.planCompaction(
    "pressure",
    { contextWindow: 131072, thresholdRatio: 0.5, retainRatio: 0.2 },
    createUsageAnchoredTokenMeter(),
  )
  // Force a partial compaction plan that retains the tail assistant message carrying inputTokens=107039.
  const partialPlan = compPlan ?? compSession.planCompaction(
    "pressure",
    { contextWindow: 5000, thresholdRatio: 0.5, retainRatio: 0.35 },
    createUsageAnchoredTokenMeter(),
  )
  if (!partialPlan || partialPlan.retainedSeqs.length === 0) {
    throw new Error("expected partial compaction plan with retained pre-compaction assistant message")
  }
  await compCtx.agent.compact(partialPlan)
  const postCompactUsage = compCtx.agent.contextUsage()
  if (postCompactUsage.baselineKind !== "estimated" || postCompactUsage.usedTokens >= 50000) {
    throw new Error(
      `post-compaction usage must stay estimated and drop sharply, got ${JSON.stringify(postCompactUsage)}`,
    )
  }
  const lastCompEnd = compEndEvents.at(-1)
  if (!lastCompEnd || lastCompEnd.afterTokens === undefined || lastCompEnd.afterTokens >= lastCompEnd.beforeTokens) {
    throw new Error(`expected compaction-end afterTokens < beforeTokens, got ${JSON.stringify(lastCompEnd)}`)
  }
  // After a real post-compaction assistant reply, cold rehydration must anchor to the NEW 25000 usage.
  await compCtx.agent.run({ userText: "continue after compaction" })
  const rehydratedPost = compCtx.agent.contextUsage()
  if (rehydratedPost.baselineKind !== "usage" || rehydratedPost.usedTokens < 25000 || rehydratedPost.usedTokens > 26000) {
    throw new Error(`expected post-compaction reply to anchor around 25000, got ${JSON.stringify(rehydratedPost)}`)
  }
  await compCtx.sessions.close()
  await compCtx.fiber.dispose()

  console.log("session recovery, token meter, and instructions acceptance passed")
} finally {
  await rm(wsDir, { recursive: true, force: true })
}
