import assert from "node:assert/strict"
import {
  callOpenAICompatibleModel,
  createOpenAICompatibleAdapter,
  createOpenAICompatibleRequest,
  parseOpenAIChunk,
  streamOpenAICompatibleModel,
  toOpenAICompatibleDelta,
} from "../llm/openai-compatible.js"
import { PROVIDER_SPECS } from "../llm/providers.js"
import type { LlmRequestError } from "../llm/errors.js"

const originalFetch = globalThis.fetch

try {
  // 1. Usage-only trailing chunk + cachedInputTokens + reasoning_content
  const reasoningChunk = parseOpenAIChunk(JSON.stringify({
    choices: [{ index: 0, delta: { reasoning_content: "step 1", content: "" } }],
  }))
  const reasoningDelta = toOpenAICompatibleDelta(reasoningChunk)
  if (reasoningDelta?.reasoning !== "step 1" || reasoningDelta.text !== undefined) {
    throw new Error(`unexpected reasoning delta: ${JSON.stringify(reasoningDelta)}`)
  }

  const usageOnlyChunk = parseOpenAIChunk(JSON.stringify({
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_cache_hit_tokens: 80,
    },
  }))
  const usageDelta = toOpenAICompatibleDelta(usageOnlyChunk)
  if (
    usageDelta?.usage?.inputTokens !== 100 ||
    usageDelta?.usage?.cachedInputTokens !== 80
  ) {
    throw new Error(`unexpected usage-only delta: ${JSON.stringify(usageDelta)}`)
  }

  // 2. HTTP 429 -> QUOTA & non-JSON 502 error preserves body snippet
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: "rate limit reached" },
  }), { status: 429 })
  let quotaCode = ""
  try {
    await callOpenAICompatibleModel({ baseUrl: "https://x.invalid", apiKey: "k" }, { model: "m", messages: [] })
  } catch (error) {
    quotaCode = (error as LlmRequestError).code
  }
  if (quotaCode !== "QUOTA") throw new Error(`expected QUOTA for 429, got ${quotaCode}`)

  globalThis.fetch = async () => new Response("<html>Bad Gateway</html>", { status: 502 })
  let badGatewayMsg = ""
  try {
    await callOpenAICompatibleModel({ baseUrl: "https://x.invalid", apiKey: "k" }, { model: "m", messages: [] })
  } catch (error) {
    badGatewayMsg = (error as Error).message
  }
  if (!badGatewayMsg.includes("Bad Gateway")) {
    throw new Error(`expected non-JSON 502 snippet, got: ${badGatewayMsg}`)
  }

  // 3. Factory adapter retries transient 503 then succeeds
  let attempts = 0
  globalThis.fetch = async () => {
    attempts += 1
    if (attempts < 3) {
      return new Response(JSON.stringify({ error: { message: "temporary overload" } }), { status: 503 })
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: "recovered after retry" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, prompt_tokens_details: { cached_tokens: 8 } },
    }), { status: 200 })
  }
  const adapter = createOpenAICompatibleAdapter(
    {
      provider: "test-retry",
      baseUrlEnv: "TEST_BASE_URL",
      apiKeyEnv: "TEST_API_KEY",
      modelEnv: "TEST_MODEL",
      contextWindowEnv: "TEST_CTX",
      maxRetries: 2,
      baseRetryDelayMs: 5,
    },
    {
      TEST_BASE_URL: "https://x.invalid/v1",
      TEST_API_KEY: "secret",
      TEST_MODEL: "test-model",
      TEST_CTX: "65536",
    },
  )
  const reply = await adapter.call([{ role: "user", text: "hi" }], [])
  if (attempts !== 3 || reply.text !== "recovered after retry" || reply.usage?.cachedInputTokens !== 8) {
    throw new Error(`retry adapter failed: attempts=${attempts}, reply=${JSON.stringify(reply)}`)
  }

  // 4. Wire-layer reasoning_content passback: keep in current user turn, strip in previous turns
  const wireReq = createOpenAICompatibleRequest(
    "deepseek-chat",
    [
      { role: "user", text: "Turn 1 question" },
      { role: "assistant", text: "Turn 1 answer", reasoning: "Turn 1 secret thought" },
      { role: "user", text: "Turn 2 question" },
      {
        role: "assistant",
        text: "",
        reasoning: "Turn 2 tool-call thought",
        toolCalls: [{ id: "tc-1", name: "read", arguments: "{\"path\":\"a.ts\"}" }],
      },
      { role: "tool", toolCallId: "tc-1", text: "file content", isError: false },
    ],
    [],
  )
  const turn1Assistant = wireReq.messages[1] as Record<string, unknown>
  const turn2Assistant = wireReq.messages[3] as Record<string, unknown>
  assert.equal("reasoning_content" in turn1Assistant, false, "completed earlier turn must strip reasoning_content")
  assert.equal(turn2Assistant.reasoning_content, "Turn 2 tool-call thought", "current user turn must preserve reasoning_content")

  // 5. DeepSeek & Qwen effort payload mappings
  assert.deepEqual(PROVIDER_SPECS.deepseek.extraBody("off"), { thinking: { type: "disabled" } })
  assert.deepEqual(PROVIDER_SPECS.deepseek.extraBody("high"), {
    thinking: { type: "enabled" },
    reasoning_effort: "high",
  })
  assert.deepEqual(PROVIDER_SPECS.deepseek.extraBody("max"), {
    thinking: { type: "enabled" },
    reasoning_effort: "max",
  })
  assert.deepEqual(PROVIDER_SPECS.qwen.extraBody("off"), { enable_thinking: false })
  assert.deepEqual(PROVIDER_SPECS.qwen.extraBody("low"), { enable_thinking: true, thinking_budget: 2048 })
  assert.deepEqual(PROVIDER_SPECS.qwen.extraBody("high"), { enable_thinking: true, thinking_budget: 8192 })
  assert.deepEqual(PROVIDER_SPECS.qwen.extraBody("max"), { enable_thinking: true })

  // 6. Streaming uses idle timeout (resets per chunk so long thinking does not time out)
  const encoder = new TextEncoder()
  globalThis.fetch = async (_url, init) => {
    const reqSignal = init?.signal as AbortSignal | undefined
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const frames = [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "think-1" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "think-2" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ]
        for (const frame of frames) {
          await new Promise((r) => setTimeout(r, 40))
          if (reqSignal?.aborted) {
            controller.error(reqSignal.reason)
            return
          }
          controller.enqueue(encoder.encode(frame))
        }
        controller.close()
      },
    })
    return new Response(body, { status: 200 })
  }
  const collected: string[] = []
  // Total duration ~160ms > timeoutMs(90ms), must succeed because each chunk arrives within 40ms
  for await (const chunk of streamOpenAICompatibleModel(
    { baseUrl: "https://x.invalid", apiKey: "k", timeoutMs: 90 },
    { model: "m", messages: [] },
  )) {
    const d = toOpenAICompatibleDelta(chunk)
    if (d?.reasoning) collected.push(d.reasoning)
    if (d?.text) collected.push(d.text)
  }
  assert.deepEqual(collected, ["think-1", "think-2", "done"])

  // Truly stalled stream with no chunks past idle timeout must fail with NETWORK timeout
  globalThis.fetch = async (_url, init) => {
    const reqSignal = init?.signal as AbortSignal | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        reqSignal?.addEventListener("abort", () => controller.error(reqSignal.reason), { once: true })
      },
    })
    return new Response(body, { status: 200 })
  }
  await assert.rejects(
    async () => {
      for await (const _chunk of streamOpenAICompatibleModel(
        { baseUrl: "https://x.invalid", apiKey: "k", timeoutMs: 50 },
        { model: "m", messages: [] },
      )) {
        // never yields
      }
    },
    /timed out/,
  )

  // 7. Non-streaming body read timeout classifies as retryable NETWORK (not PROVIDER),
  //    while genuinely malformed JSON classifies as non-retryable PROVIDER
  let timeoutBodyAttempts = 0
  globalThis.fetch = async (_url, init) => {
    timeoutBodyAttempts += 1
    const reqSignal = init?.signal as AbortSignal | undefined
    if (timeoutBodyAttempts === 1) {
      const stalledBody = new ReadableStream<Uint8Array>({
        start(controller) {
          const keepAlive = setTimeout(() => {}, 500)
          reqSignal?.addEventListener(
            "abort",
            () => {
              clearTimeout(keepAlive)
              controller.error(reqSignal.reason)
            },
            { once: true },
          )
        },
      })
      return new Response(stalledBody, { status: 200 })
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: "recovered after body timeout" }, finish_reason: "stop" }],
    }), { status: 200 })
  }
  const timeoutRetryAdapter = createOpenAICompatibleAdapter(
    {
      provider: "test-body-timeout",
      baseUrlEnv: "TEST_BASE_URL",
      apiKeyEnv: "TEST_API_KEY",
      modelEnv: "TEST_MODEL",
      contextWindowEnv: "TEST_CTX",
      maxRetries: 2,
      baseRetryDelayMs: 5,
      timeoutMs: 40,
    },
    {
      TEST_BASE_URL: "https://x.invalid/v1",
      TEST_API_KEY: "secret",
      TEST_MODEL: "test-model",
      TEST_CTX: "65536",
    },
  )
  const recoveredFromBodyTimeout = await timeoutRetryAdapter.call([{ role: "user", text: "summarize" }], [])
  assert.equal(timeoutBodyAttempts, 2, "body read timeout must trigger automatic NETWORK retry")
  assert.equal(recoveredFromBodyTimeout.text, "recovered after body timeout")

  globalThis.fetch = async () => new Response("<html>not json</html>", { status: 200 })
  let malformedCode = ""
  try {
    await callOpenAICompatibleModel({ baseUrl: "https://x.invalid", apiKey: "k" }, { model: "m", messages: [] })
  } catch (error) {
    malformedCode = (error as LlmRequestError).code
  }
  assert.equal(malformedCode, "PROVIDER", "genuinely malformed JSON must remain non-retryable PROVIDER")

  console.log("llm resilience and usage acceptance passed")
} finally {
  globalThis.fetch = originalFetch
}
