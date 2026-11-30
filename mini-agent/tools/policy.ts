import type { Context } from "@deepseek-ai/cordis"
import type { ToolPreDecision } from "./permission.js"

const APPROVAL_REASONS: Readonly<Record<string, string>> = {
  write: "This tool changes a file and needs your approval.",
  edit: "This tool changes a file and needs your approval.",
  bash: "This tool runs a shell command and needs your approval.",
}

/** 为需要人工确认的工具注册策略。 */
export const toolPolicyPlugin = {
  name: "tool-policy",

  apply(ctx: Context) {
    ctx.effect(() => {
      return ctx.on("tools/pre-execute", async (execution, next): Promise<ToolPreDecision> => {
        const reason = APPROVAL_REASONS[execution.name]
        if (reason) {
          return { kind: "ask", reason }
        }
        return next()
      })
    }, "tool policy handlers")
  },
}
