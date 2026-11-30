import { parseArgs } from "node:util"
import { Context } from "@deepseek-ai/cordis"
import {
  installAgentRuntime,
  type InstalledAgentRuntime,
} from "./agent/runtime.js"
import { readPositiveIntEnv } from "./core/utils.js"
import { WorkspaceRegistry } from "./core/workspace.js"
import { GuiPlugin } from "./gui.js"
import { deepseekPlugin } from "./llm/deepseek.js"
import { qwenPlugin } from "./llm/qwen.js"
import { llmPlugin } from "./llm/service.js"
import { SubagentService } from "./subagents/service.js"
import { TuiPlugin } from "./tui.js"

const HELP_TEXT = `Mini-Harness — Event-sourced, plugin-driven AI Agent runtime

Usage:
  pnpm run mini-agent [-- --provider <qwen|deepseek>]
  pnpm run mini-agent:gui [-- --port <number>] [--provider <qwen|deepseek>]

Options:
  --gui                 Start local Web GUI server instead of TUI
  --port <number>       HTTP port for Web GUI (default: MINI_AGENT_GUI_PORT or 4317)
  --provider <name>     LLM provider: qwen | deepseek (default: MINI_AGENT_PROVIDER or qwen)
  -h, --help            Show this help message
`

const { values } = parseArgs({
  args: process.argv.slice(2),
  strict: true,
  options: {
    gui: { type: "boolean", default: false },
    port: { type: "string" },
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

const guiPort = values.port !== undefined
  ? parsePort(values.port)
  : readPositiveIntEnv(process.env.MINI_AGENT_GUI_PORT, 4317)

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
  if (values.gui) {
    await context.plugin(GuiPlugin)
    const url = await context.gui.start(guiPort)
    console.log(`Mini-Harness GUI: ${url}`)
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop)
        process.off("SIGTERM", stop)
        resolve()
      }
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
    })
    context.gui.cancel()
    await context.agent.whenIdle()
  } else {
    await context.plugin(TuiPlugin)
    await context.tui.start()
  }
} finally {
  // 有序收口：先停所有子 Agent，再销毁主 Agent Runtime（自动停止任务并关闭 SessionStore），最后销毁根 Context。
  await context.subagents?.close().catch(() => undefined)
  await agentRuntime?.dispose().catch(() => undefined)
  await context.fiber.dispose()
}

function parsePort(raw: string): number {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${raw}`)
  }
  return port
}
