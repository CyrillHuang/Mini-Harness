import { parseArgs } from "node:util"
import { Context } from "@deepseek-ai/cordis"
import {
  installAgentRuntime,
  type InstalledAgentRuntime,
} from "./agent/runtime.js"
import { WorkspaceRegistry } from "./core/workspace.js"
import { deepseekPlugin } from "./llm/deepseek.js"
import { qwenPlugin } from "./llm/qwen.js"
import { llmPlugin } from "./llm/service.js"
import { SubagentService } from "./subagents/service.js"
import { TuiPlugin } from "./tui.js"

const HELP_TEXT = `Mini-Harness — Terminal-native, event-sourced AI Agent runtime

Usage:
  pnpm run mini-agent [-- --provider <qwen|deepseek>]

Options:
  --provider <name>     LLM provider: qwen | deepseek (default: MINI_AGENT_PROVIDER or qwen)
  -h, --help            Show this help message
`

const { values } = parseArgs({
  args: process.argv.slice(2),
  strict: true,
  options: {
    provider: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
})

if (values.help) {
  console.log(HELP_TEXT)
  process.exit(0)
}

const provider = values.provider ?? process.env.MINI_AGENT_PROVIDER ?? "qwen"
const providerPlugin = provider === "qwen"
  ? qwenPlugin
  : provider === "deepseek"
    ? deepseekPlugin
    : undefined

if (!providerPlugin) {
  throw new Error(`Unknown provider "${provider}". Expected "qwen" or "deepseek".`)
}

/** 组合应用插件，并负责整个 Context 的有序启动与优雅关闭。 */
const context = new Context()
let agentRuntime: InstalledAgentRuntime | undefined

try {
  await context.plugin(WorkspaceRegistry)
  await context.plugin(llmPlugin)
  await context.plugin(providerPlugin)
  await context.plugin(SubagentService)
  agentRuntime = await installAgentRuntime(context, {
    provider,
  })
  await context.plugin(TuiPlugin)
  await context.tui.start()
} finally {
  // 有序收口：先停所有子 Agent，再销毁主 Agent Runtime（自动停止任务并关闭 SessionStore），最后销毁根 Context。
  await context.subagents?.close().catch(() => undefined)
  await agentRuntime?.dispose().catch(() => undefined)
  await context.fiber.dispose()
}
