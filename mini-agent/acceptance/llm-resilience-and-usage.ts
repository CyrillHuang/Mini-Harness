import {
  callOpenAICompatibleModel,
  createOpenAICompatibleAdapter,
  parseOpenAIChunk,
  toOpenAICompatibleDelta,
} from "../llm/openai-compatible.js"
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

  console.log("llm resilience and usage acceptance passed")
} finally {
  globalThis.fetch = originalFetch
}
