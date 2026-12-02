import { Context } from "@deepseek-ai/cordis"
import {
  installAgentRuntime,
  type InstalledAgentRuntime,
} from "./agent/runtime.js"
import {
  CLI_HELP_TEXT,
  CliUsageError,
  composeHeadlessPrompt,
  parseCliArgs,
  type CliOptions,
} from "./cli.js"
import { WorkspaceRegistry } from "./core/workspace.js"
import { readPipedStdin, runHeadless } from "./headless.js"
import { ProviderConfigService } from "./llm/providers.js"
import { llmPlugin } from "./llm/service.js"
import { SubagentService } from "./subagents/service.js"
import { TuiPlugin } from "./tui.js"

let options: CliOptions
try {
  options = parseCliArgs(process.argv.slice(2), process.cwd())
} catch (error) {
  if (error instanceof CliUsageError) {
    console.error(`error: ${error.message}`)
    process.exit(error.exitCode)
  }
  throw error
}

if (options.help) {
  console.log(CLI_HELP_TEXT)
  process.exit(0)
}

let headlessPrompt: string | undefined
if (options.headless) {
  const pipedStdin = await readPipedStdin()
  headlessPrompt = composeHeadlessPrompt(options.prompt, pipedStdin)
  if (!headlessPrompt) {
    console.error("error: Headless mode (-p/--print) requires a prompt argument or non-empty stdin.")
    process.exit(2)
  }
}

/** 组合应用插件，并负责整个 Context 的有序启动与优雅关闭。 */
const context = new Context()
let agentRuntime: InstalledAgentRuntime | undefined
const stop = new AbortController()
const onSignal = () => {
  stop.abort()
}
if (options.headless) {
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
}

try {
  await context.plugin(WorkspaceRegistry)
  await context.plugin(llmPlugin)
  await context.plugin(ProviderConfigService, {
    ...(options.provider ? { initialProvider: options.provider } : {}),
    ...(options.model ? { initialModel: options.model } : {}),
  })
  await context.plugin(SubagentService)
  agentRuntime = await installAgentRuntime(context, {
    provider: context.providers.activeProvider,
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    ...(options.approvalMode ? { policy: { mode: options.approvalMode } } : {}),
  })

  if (options.headless && headlessPrompt) {
    const outcome = await runHeadless(agentRuntime.context, {
      cwd: options.cwd,
      prompt: headlessPrompt,
      sessionMode: options.sessionMode,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      json: options.json,
      preserveModelOverride: Boolean(options.provider || options.model),
      signal: stop.signal,
    })
    process.exitCode = outcome.exitCode
  } else {
    await context.plugin(TuiPlugin)
    await context.tui.start({
      cwd: options.cwd,
      sessionMode: options.sessionMode,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      preserveModelOverride: Boolean(options.provider || options.model),
      ...(options.approvalMode ? { approvalModeOverride: options.approvalMode } : {}),
    })
  }
} finally {
  if (options.headless) {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
  // 有序收口：先停所有子 Agent，再销毁主 Agent Runtime（自动停止任务并关闭 SessionStore），最后销毁根 Context。
  await context.subagents?.close().catch(() => undefined)
  await agentRuntime?.dispose().catch(() => undefined)
  await context.fiber.dispose()
}
