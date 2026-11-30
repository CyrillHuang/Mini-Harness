import { createOpenAICompatibleProviderPlugin } from "./openai-compatible.js"

export const qwenPlugin = createOpenAICompatibleProviderPlugin({
  provider: "qwen",
  baseUrlEnv: "QWEN_BASE_URL",
  apiKeyEnv: "DASHSCOPE_API_KEY",
  modelEnv: "QWEN_MODEL",
  contextWindowEnv: "QWEN_CONTEXT_WINDOW",
  thinkingEnv: "QWEN_THINKING",
  extraBody: (thinkingEnabled) => ({
    enable_thinking: thinkingEnabled,
  }),
})
