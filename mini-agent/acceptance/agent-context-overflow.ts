import "./isolated-home.js"
import assert from "node:assert/strict"
import { Context } from "@deepseek-ai/cordis"
import { AgentPlugin } from "../agent/service.js"
import { approvalPlugin } from "../tools/approval.js"
import { toolRegistryPlugin } from "../tools/registry.js"
import { llmPlugin } from "../llm/service.js"
import {
  createLlmRequestError,
} from "../llm/errors.js"
import { PromptService } from "../prompt/service.js"
import { Session } from "../session/session.js"
import { SessionPlugin } from "../session/service.js"
import { createUsageAnchoredTokenMeter } from "../session/token-meter.js"
import type { AssistantReply, Message } from "../types.js"

type Scenario = "recovered" | "still-overflowing"

async function runScenario(scenario: Scenario) {
  const context = new Context()
  await context.plugin(PromptService)
  await context.plugin(llmPlugin)
  await context.plugin(approvalPlugin)
  await context.plugin(toolRegistryPlugin)
  await context.plugin(SessionPlugin)

  const session = context.sessions.create({
    cwd: process.cwd(),
    name: `context-overflow-${scenario}`,
  })
  context.sessions.select(session.sessionId)
  await session.append({
    type: "user/message",
    data: { role: "user", text: "old question" },
    surfaceOp: "append",
  })
  await session.append({
    type: "assistant/message",
    data: { role: "assistant", text: "old answer" },
    surfaceOp: "append",
  })

  let requests = 0
  let summaryMessages: readonly { role: string; text?: string }[] | undefined
  context.llm.registerAdapter("overflow-test", {
    model: "overflow-test-model",
    contextWindow: 1000,
    async call(messages, _tools, _signal, system): Promise<AssistantReply> {
      requests += 1
      if (system?.includes("You summarize conversation history")) {
        summaryMessages = messages as readonly { role: string; text?: string }[]
      }
      if (requests === 1 || (scenario === "still-overflowing" && requests === 3)) {
        throw createLlmRequestError({
          code: "CONTEXT_WINDOW_EXCEEDED",
          message: "maximum context length exceeded",
        })
      }
      if (requests === 2) {
        return { role: "assistant", text: "summary" }
      }
      return { role: "assistant", text: "recovered answer" }
    },
  })

  const errors: unknown[] = []
  const detach = context.on("agent/request-error", async ({ failure }, next) => {
    errors.push(failure)
    return next()
  })

  await context.plugin(AgentPlugin, {
    provider: "overflow-test",
    compaction: {
      contextWindow: 1000,
      thresholdRatio: 1,
      retainRatio: 0,
    },
  })

  const result = await context.agent.run({ userText: "new question" })
  detach()

  const compactionEvents = session.entries().filter((entry) =>
    entry.type === "compaction/start"
    || entry.type === "compaction/summary"
    || entry.type === "compaction/end",
  )
  const replacementEvents = session.entries().filter((entry) =>
    entry.surfaceOp !== undefined && entry.surfaceOp !== "append",
  )

  await context.fiber.dispose()
  return { requests, errors, result, compactionEvents, replacementEvents, summaryMessages }
}

const recovered = await runScenario("recovered")
if (recovered.requests !== 3) {
  throw new Error(`expected summary plus one retry, got ${recovered.requests} requests`)
}
if (recovered.errors.length !== 1) {
  throw new Error(`expected one request-error event, got ${recovered.errors.length}`)
}
if (recovered.result.reason.kind !== "completed") {
  throw new Error(`recovered turn ended as ${recovered.result.reason.kind}`)
}
if (recovered.result.finalText !== "recovered answer") {
  throw new Error(`unexpected recovered answer: ${recovered.result.finalText}`)
}
if (recovered.compactionEvents.length !== 3 || recovered.replacementEvents.length !== 1) {
  throw new Error("successful recovery did not persist a complete compaction replacement")
}
if (
  recovered.summaryMessages?.length !== 1 ||
  recovered.summaryMessages[0]?.role !== "user" ||
  !recovered.summaryMessages[0]?.text?.includes("[assistant]")
) {
  throw new Error("summary request was not isolated as a plain transcript")
}

const failed = await runScenario("still-overflowing")
if (failed.requests !== 3) {
  throw new Error(`expected exactly one retry after compaction, got ${failed.requests} requests`)
}
if (failed.result.reason.kind !== "error") {
  throw new Error(`persistent overflow ended as ${failed.result.reason.kind}`)
}
if (failed.replacementEvents.length !== 1) {
  throw new Error("persistent overflow should retain the first compaction replacement")
}
const finalError = failed.result.reason.kind === "error" ? failed.result.reason.error : ""
if (!finalError.includes("maximum context length exceeded")) {
  throw new Error(`original overflow error was not preserved: ${finalError}`)
}

// 3. Improvement 1: active-turn reasoning_content counts toward retain budget so older turns get compacted
{
  const session = new Session()
  const t1User = await session.append({
    type: "user/message",
    data: { role: "user", text: "Turn 1 context ".repeat(40) },
    surfaceOp: "append",
  })
  await session.append({
    type: "assistant/message",
    data: { role: "assistant", text: "Turn 1 reply ".repeat(40), reasoning: "old reasoning ".repeat(200) },
    surfaceOp: "append",
  })
  await session.append({
    type: "user/message",
    data: { role: "user", text: "Turn 2 context ".repeat(20) },
    surfaceOp: "append",
  })
  await session.append({
    type: "assistant/message",
    data: { role: "assistant", text: "Turn 2 reply ".repeat(20) },
    surfaceOp: "append",
  })
  const t3User = await session.append({
    type: "user/message",
    data: { role: "user", text: "Turn 3 edit task" },
    surfaceOp: "append",
  })
  const t3Asst = await session.append({
    type: "assistant/message",
    data: {
      role: "assistant",
      text: "",
      reasoning: "deep step reasoning ".repeat(140), // ~700 tokens (> 200 retain budget)
      toolCalls: [{ id: "tc-big", name: "edit", arguments: "{}" }],
    },
    surfaceOp: "append",
  })
  const t3Tool = await session.append({
    type: "tool/result",
    data: { role: "tool", toolCallId: "tc-big", text: "ok", isError: false },
    surfaceOp: "append",
  })

  const plan = session.planCompaction(
    "pressure",
    { contextWindow: 1000, thresholdRatio: 0.8, retainRatio: 0.2 },
    createUsageAnchoredTokenMeter(),
  )
  assert.ok(plan, "expected pressure compaction when active reasoning pushes pressure over threshold")
  assert.equal(plan.shadowedRange.start, t1User.seq)
  assert.equal(plan.shadowedRange.end, t3User.seq, "everything before the heavy active step should be compacted")
  assert.deepEqual(
    plan.retainedSeqs,
    [t3Asst.seq, t3Tool.seq],
    "only the final completed tool pair should be retained when its active reasoning exceeds retain budget",
  )
}

// 4. Improvement 2: single giant reasoning step overflowing 100% escalates to full-surface compaction
//    on context-overflow (unloading reasoning legally without 400) and preserves full Layer 3 SessionHistory
{
  const context = new Context()
  await context.plugin(PromptService)
  await context.plugin(llmPlugin)
  await context.plugin(approvalPlugin)
  await context.plugin(toolRegistryPlugin)
  await context.plugin(SessionPlugin)

  context.toolRegistry.register({
    schema: {
      type: "function",
      function: {
        name: "noop_write",
        description: "Test tool",
        parameters: { type: "object", properties: {} },
      },
    },
    async execute() {
      return "wrote pelican.html successfully"
    },
  })

  const session = context.sessions.create({ cwd: process.cwd(), name: "giant-reasoning-overflow" })
  context.sessions.select(session.sessionId)

  const giantReasoning = "massive chain of thought ".repeat(300) // ~1875 tokens > 1000 contextWindow
  let step2Attempts = 0
  let summaryPromptText = ""
  let retryMessages: Message[] = []

  context.llm.registerAdapter("giant-reasoning-test", {
    model: "giant-reasoning-model",
    contextWindow: 1000,
    async call(messages, _tools, _signal, system): Promise<AssistantReply> {
      if (system?.includes("You summarize conversation history")) {
        summaryPromptText = messages[0]?.role === "user" ? messages[0].text : ""
        return { role: "assistant", text: "User asked to draw pelican; noop_write wrote pelican.html." }
      }
      if (messages.length === 1 && messages[0]?.role === "user" && messages[0].text === "Draw pelican") {
        return {
          role: "assistant",
          text: "",
          reasoning: giantReasoning,
          toolCalls: [{ id: "tc-giant-1", name: "noop_write", arguments: "{}" }],
        }
      }
      step2Attempts += 1
      if (step2Attempts === 1) {
        throw createLlmRequestError({
          code: "CONTEXT_WINDOW_EXCEEDED",
          message: "context length exceeded due to giant reasoning",
        })
      }
      retryMessages = [...messages]
      return { role: "assistant", text: "Finished drawing pelican." }
    },
  })

  await context.plugin(AgentPlugin, {
    provider: "giant-reasoning-test",
    compaction: {
      contextWindow: 1000,
      thresholdRatio: 1, // force step 2 to hit provider overflow directly
      retainRatio: 0.2,
    },
  })

  const runResult = await context.agent.run({ userText: "Draw pelican" })
  assert.equal(runResult.reason.kind, "completed", "giant reasoning overflow should recover via full-surface compaction")
  assert.equal(runResult.finalText, "Finished drawing pelican.")
  assert.equal(step2Attempts, 2, "should recover on the first retry")
  assert.ok(!summaryPromptText.includes("massive chain of thought"), "summarizer must not receive raw reasoning")
  assert.ok(summaryPromptText.includes("wrote pelican.html successfully"), "summarizer must preserve final tool result")
  assert.equal(retryMessages.length, 1, "retry payload should be a single compacted summary message")
  assert.ok(
    retryMessages[0]?.role === "user" && retryMessages[0].text.startsWith("<compacted-summary>\n"),
    "full-surface compaction should unload giant reasoning legally",
  )

  // Layer 3 SessionHistory still keeps the entire original conversation + compaction divider
  const history = session.history()
  assert.ok(history.some((item) => item.kind === "message" && item.message.role === "user" && item.message.text === "Draw pelican"))
  assert.ok(history.some((item) => item.kind === "message" && item.message.role === "assistant" && item.message.reasoning === giantReasoning))
  assert.ok(history.some((item) => item.kind === "compaction"))

  // Anti-loop guard: sole <compacted-summary> must return null on context-overflow
  const soleSummarySession = new Session()
  await soleSummarySession.append({
    type: "user/message",
    data: { role: "user", text: "<compacted-summary>\nalready compacted\n</compacted-summary>" },
    surfaceOp: "append",
  })
  const loopPlan = soleSummarySession.planCompaction(
    "context-overflow",
    { contextWindow: 1000, thresholdRatio: 0.8, retainRatio: 0.2 },
    createUsageAnchoredTokenMeter(),
  )
  assert.equal(loopPlan, null, "sole compacted summary must never trigger infinite compaction loop")

  await context.fiber.dispose()
}

console.log("agent context overflow acceptance passed")
