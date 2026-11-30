import type { Context } from "@deepseek-ai/cordis"
import { resolveWorkspacePath } from "../core/fs-atomic.js"

const PATH_GUARDED_TOOLS = new Set(["read", "write", "edit", "list", "glob", "grep"])

/** 阻止所有文件与检索工具通过相对路径或软链接逃逸出当前工作区。 */
export const workspaceGuardPlugin = {
  name: "workspace-guard",
  inject: ["toolRegistry"],

  apply(ctx: Context) {
    ctx.effect(() => {
      return ctx.toolRegistry.registerGuard(async (execution, args) => {
        if (!PATH_GUARDED_TOOLS.has(execution.name)) return undefined

        const pathValue = args.path
        if (pathValue === undefined) return undefined
        if (typeof pathValue !== "string") return "Tool path argument must be a string."

        const workspaceRoot = execution.cwd ?? process.cwd()
        const check = await resolveWorkspacePath(workspaceRoot, pathValue)
        return check.ok ? undefined : check.reason
      })
    }, "workspace guard")
  },
}
