import "./isolated-home.js"
import { Context } from "@deepseek-ai/cordis"
import { AgentPlugin } from "../agent/service.js"
import { llmPlugin } from "../llm/service.js"
import { approvalPlugin } from "../tools/approval.js"
import { toolRegistryPlugin } from "../tools/registry.js"
import { PromptService } from "../prompt/service.js"
import { SessionPlugin } from "../session/service.js"
import { createLlmRequestError } from "../llm/errors.js"
import type { AssistantReply, LlmDelta } from "../types.js"

const context = new Context()
await context.plugin(PromptService)
await context.plugin(llmPlugin)
await context.plugin(approvalPlugin)
await context.plugin(toolRegistryPlugin)
await context.plugin(SessionPlugin)

const session = context.sessions.create({ cwd: process.cwd(), name: "stream-overflow" })
context.sessions.select(session.sessionId)
await session.append({
  type: "user/message",
  data: { role: "user", text: "old context" },
  surfaceOp: "append",
})
await session.append({
  type: "assistant/message",
  data: { role: "assistant", text: "old answer" },
  surfaceOp: "append",
})

let streamRequests = 0
let summaryRequests = 0
let summaryEffort: string | undefined
const emittedDeltas: string[] = []
context.llm.registerAdapter("stream-overflow", {
  model: "stream-overflow-model",
  contextWindow: 1000,
  async call(): Promise<AssistantReply> {
    throw new Error("streaming-capable adapter should stream summary instead of non-streaming call")
  },
  async *stream(_messages, tools, signal, system, callOptions): AsyncGenerator<LlmDelta> {
    if (tools.length === 0 && system?.includes("summarize conversation history")) {
      summaryRequests += 1
      summaryEffort = callOptions?.effort
      yield { reasoning: "silent summary thought" }
      yield { text: "summary " }
      yield { text: "text" }
      yield { finishReason: "stop" }
      return
    }
    streamRequests += 1
    if (streamRequests === 1) {
      yield { text: "discarded partial" }
      signal?.throwIfAborted()
      throw createLlmRequestError({
        code: "CONTEXT_WINDOW_EXCEEDED",
        message: "maximum context length exceeded",
      })
    }
    yield { text: "final answer" }
    yield { finishReason: "stop" }
  },
})

const discarded: Array<{ turn: number; step: number }> = []
const detach = context.on("agent/assistant-attempt-discard", (payload) => {
  discarded.push(payload)
})
const detachDelta = context.on("agent/assistant-delta", (delta) => {
  if (delta.text) emittedDeltas.push(delta.text)
})

await context.plugin(AgentPlugin, {
  provider: "stream-overflow",
  compaction: {
    contextWindow: 1000,
    thresholdRatio: 1,
    retainRatio: 0,
  },
})

const result = await context.agent.run({ userText: "new question" })
detach()
detachDelta()

if (streamRequests !== 2 || summaryRequests !== 1) {
  throw new Error(`unexpected request counts: stream=${streamRequests}, summary=${summaryRequests}`)
}
if (summaryEffort !== "medium") {
  throw new Error(`expected summary effort=medium, got ${summaryEffort}`)
}
if (emittedDeltas.some((text) => text.includes("summary"))) {
  throw new Error(`summary stream must stay silent, leaked deltas: ${JSON.stringify(emittedDeltas)}`)
}
if (discarded.length !== 1 || discarded[0]?.turn !== 1 || discarded[0]?.step !== 1) {
  throw new Error(`unexpected discarded attempts: ${JSON.stringify(discarded)}`)
}
if (result.finalText !== "final answer") {
  throw new Error(`unexpected final text: ${result.finalText}`)
}
if (result.messages.some((message) =>
  message.role === "assistant" && message.text === "discarded partial",
)) {
  throw new Error("partial failed stream was persisted")
}
if (!result.messages.some((message) =>
  message.role === "assistant" && message.text === "final answer",
)) {
  throw new Error("successful retry was not persisted")
}

await context.fiber.dispose()
console.log("agent streaming overflow acceptance passed")
