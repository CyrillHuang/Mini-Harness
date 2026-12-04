import type { Context, Fiber } from "@deepseek-ai/cordis"
import { JobService } from "../jobs/service.js"
import { jobToolsPlugin } from "../jobs/plugin.js"
import { attachMcpServers, type AttachedMcpHandle } from "../mcp/plugin.js"
import { PromptService } from "../prompt/service.js"
import { systemPromptPlugin } from "../prompt/system-prompt.js"
import { SessionPlugin } from "../session/service.js"
import { approvalPlugin } from "../tools/approval.js"
import { basicToolsPlugin, type BasicToolProfile } from "../tools/basic.js"
import { toolPolicyPlugin, type ToolPolicyOptions } from "../tools/policy.js"
import { toolRegistryPlugin } from "../tools/registry.js"
import { workspaceGuardPlugin } from "../tools/workspace-guard.js"
import { AgentPlugin, type AgentOptions } from "./service.js"
import { subagentToolPlugin } from "../subagents/plugin.js"

const AGENT_RUNTIME_SERVICES = [
  "agent",
  "sessions",
  "prompt",
  "toolRegistry",
  "approval",
  "jobs",
] as const

export type InstalledAgentRuntime = Readonly<{
  context: Context
  dispose: () => Promise<void>
}>

/** 为一次 Agent activation 创建相互关联、但与父级不同的服务作用域。 */
export function isolateAgentRuntime(
  parent: Context,
): Context {
  let child = parent
  for (const service of AGENT_RUNTIME_SERVICES) {
    child = child.isolate(service)
  }
  return child
}

export type InstallAgentRuntimeOptions = AgentOptions & {
  /** 是否注册 delegate 子 Agent 工具；达到嵌套深度上限时由 SubagentService 关闭。 */
  enableDelegation?: boolean
  /** 工具权限配置档：full（完整读写与命令）或 read-only（仅挂载只读探索工具）。 */
  toolProfile?: BasicToolProfile
  /** 可选工具权限策略覆盖（如 CLI --mode 临时覆盖，不覆写全局 settings.json）。 */
  policy?: ToolPolicyOptions
}

/**
 * 安装一次 Agent 运行所需的私有能力。
 * LLM provider 和 workspace 属于上层共享能力，不在这里重复安装。
 */
export async function installAgentRuntime(
  ctx: Context,
  options: InstallAgentRuntimeOptions,
): Promise<InstalledAgentRuntime> {
  const { enableDelegation = true, toolProfile = "full", policy, ...agentOptions } = options
  const fibers: Fiber[] = []
  const install = async (fiber: Fiber & PromiseLike<Fiber>): Promise<void> => {
    fibers.push(fiber)
    await fiber
  }

  let mcpHandle: AttachedMcpHandle | undefined
  try {
    await install(ctx.plugin(SessionPlugin))
    await install(ctx.plugin(PromptService))
    await install(ctx.plugin(approvalPlugin))
    await install(ctx.plugin(toolRegistryPlugin))
    await install(ctx.plugin(toolPolicyPlugin, policy))
    await install(ctx.plugin(workspaceGuardPlugin))
    await install(ctx.plugin(JobService))
    await install(ctx.plugin(basicToolsPlugin, { profile: toolProfile }))
    await install(ctx.plugin(AgentPlugin, agentOptions))
    if (toolProfile === "full") {
      await install(ctx.plugin(jobToolsPlugin))
    }
    if (enableDelegation && toolProfile === "full") {
      await install(ctx.plugin(subagentToolPlugin))
    }
    await install(ctx.plugin(systemPromptPlugin))
    await install(ctx.plugin({
      name: "agent-runtime-context",
      inject: [...AGENT_RUNTIME_SERVICES, "llm"],
      apply() {},
    }))
    const readyCtx = fibers.at(-1)?.ctx
    if (toolProfile === "full" && readyCtx) {
      mcpHandle = await attachMcpServers(readyCtx)
    }
  } catch (error) {
    try {
      await mcpHandle?.close()
      await disposeFibers(fibers)
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Agent runtime setup and cleanup both failed",
      )
    }
    throw error
  }

  const runtimeContext = fibers.at(-1)?.ctx
  if (!runtimeContext) throw new Error("Agent runtime context was not created")
  let disposed = false
  return {
    context: runtimeContext,
    async dispose() {
      if (disposed) return
      disposed = true
      const errors: unknown[] = []
      // 先中止正在运行的 Agent 与后台任务并等待收敛，再关闭 MCP 与 Session 存储。
      try {
        runtimeContext.agent.cancel("runtime disposed")
        await runtimeContext.jobs.close()
        await mcpHandle?.close()
        await runtimeContext.agent.whenIdle()
      } catch (error) {
        errors.push(error)
      }
      try {
        await runtimeContext.sessions.close()
      } catch (error) {
        errors.push(error)
      }
      try {
        await disposeFibers(fibers)
      } catch (error) {
        errors.push(error)
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, "Failed to dispose Agent runtime")
      }
    },
  }
}

async function disposeFibers(fibers: readonly Fiber[]): Promise<void> {
  const errors: unknown[] = []
  for (const fiber of [...fibers].reverse()) {
    try {
      await fiber.dispose()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Failed to dispose Agent runtime")
  }
}
