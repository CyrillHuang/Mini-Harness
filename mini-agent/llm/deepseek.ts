import { createOpenAICompatibleProviderPlugin } from "./openai-compatible.js"

export const deepseekPlugin = createOpenAICompatibleProviderPlugin({
  provider: "deepseek",
  baseUrlEnv: "DEEPSEEK_BASE_URL",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  modelEnv: "DEEPSEEK_MODEL",
  contextWindowEnv: "DEEPSEEK_CONTEXT_WINDOW",
  thinkingEnv: "DEEPSEEK_THINKING",
  extraBody: (thinkingEnabled) => ({
    thinking: { type: thinkingEnabled ? "enabled" : "disabled" },
  }),
})
