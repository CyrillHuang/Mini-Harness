import type { Context } from "@deepseek-ai/cordis"
import type { Tool } from "../types.js"
import type { SubagentMode } from "./types.js"

type DelegateArguments = {
  prompt?: unknown
  name?: unknown
  mode?: unknown
}

function isSubagentMode(value: unknown): value is SubagentMode {
  return value === "explore" || value === "worker"
}

function createDelegateTool(ctx: Context): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: "delegate",
        description: "Delegate a focused task to a one-shot child agent and wait for its result. "
          + "Use mode=\"explore\" for read-only codebase inspection (runs concurrently with no write/shell tools) "
          + "and mode=\"worker\" (default) for editing files or running shell commands. "
          + "When success is true, trust and synthesize the returned report instead of re-reading all the same files; "
          + "follow up or spot-check if success is false, step_budget_reached is true, or a tool call was denied.",
        parameters: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "A self-contained task for the child agent.",
            },
            name: {
              type: "string",
              description: "Optional human-readable child session name.",
            },
            mode: {
              type: "string",
              enum: ["explore", "worker"],
              description: "Subagent role: \"explore\" (read-only, parallel-safe) or \"worker\" (full read/write/bash, exclusive). Defaults to \"worker\".",
            },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
      },
    },
    isConcurrencySafe: (rawArgs) => (rawArgs as DelegateArguments | undefined)?.mode === "explore",
    async execute(rawArgs, signal, _cwd, callId) {
      const args = rawArgs as DelegateArguments
      if (typeof args.prompt !== "string" || args.prompt.trim().length === 0) {
        throw new Error("delegate prompt must be a non-empty string")
      }
      if (args.name !== undefined && typeof args.name !== "string") {
        throw new Error("delegate name must be a string")
      }
      if (args.mode !== undefined && !isSubagentMode(args.mode)) {
        throw new Error('delegate mode must be "explore" or "worker"')
      }
      const mode: SubagentMode = args.mode ?? "worker"
      signal?.throwIfAborted()

      const run = await ctx.subagents.start(ctx, {
        prompt: args.prompt,
        mode,
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(callId === undefined ? {} : { toolCallId: callId }),
        signal,
      })
      const result = await run.result
      signal?.throwIfAborted()
      // 仅对安全/审批拒绝、空终稿、步数截断或异常终态标记 success=false；
      // 探索期探路 ENOENT 或执行期自愈的普通工具报错不否决整体成功（仍透传 tool_errors 供诊断）。
      const hasSecurityDenial = result.toolErrors.some((entry) =>
        entry.text.startsWith("Tool call denied:"),
      )
      const success =
        result.stopReason === "completed" &&
        result.finalText.trim().length > 0 &&
        !result.stepBudgetReached &&
        !hasSecurityDenial
      return JSON.stringify({
        child_session_id: result.childSessionId,
        mode,
        stop_reason: result.stopReason,
        success,
        ...(result.stepBudgetReached ? { step_budget_reached: true } : {}),
        tool_errors: result.toolErrors,
        text: result.finalText,
        ...(result.error ? { error: result.error } : {}),
      })
    },
  }
}

/** 注册模型可见的 one-shot 委派工具。 */
export const subagentToolPlugin = {
  name: "subagent-tool",
  inject: ["subagents", "toolRegistry", "prompt", "agent"],

  apply(ctx: Context) {
    ctx.effect(() => {
      const disposeTool = ctx.toolRegistry.register(createDelegateTool(ctx))
      const removeGuidance = ctx.prompt.guideline(
        "Use delegate for focused, self-contained subtasks: pass mode=\"explore\" for read-only parallel codebase research and mode=\"worker\" (default) when modifying files or running commands; trust successful explore reports instead of re-reading every file yourself, and check success, step_budget_reached, or denied tool_errors before claiming completion.",
        120,
      )
      return () => {
        removeGuidance()
        disposeTool()
      }
    }, "subagent tool registration")
  },
}
