import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import type { PreStepDecision } from "./service.js"

const SECTION_NAME = "workspace:instructions"
const SECTION_ORDER = 500
const IGNORED_READ_ERRORS = new Set(["ENOENT", "EISDIR", "ENOTDIR", "EACCES"])

export type AgentInstructionsOptions = {
  /** 当前 Agent 工作区；不提供时从当前 Session 的 cwd 读取。 */
  workspacePath?: string
  /** 工作区规则文件名，默认 AGENTS.md。 */
  fileName?: string
}

/** 把工作区 AGENTS.md 同步到 System Prompt，不污染 Session 对话历史。 */
export const agentInstructionsPlugin = {
  name: "agent-instructions",
  inject: ["agent", "prompt"],

  apply(
    ctx: Context,
    options: AgentInstructionsOptions = {},
  ) {
    const fileName = options.fileName ?? "AGENTS.md"

    ctx.effect(() => {
      const dispose = ctx.on("agent/pre-step", async (payload, next): Promise<PreStepDecision> => {
        const decision = await next()
        if (decision.kind === "reject" || payload.signal.aborted) {
          return decision
        }

        const workspacePath = options.workspacePath ?? ctx.agent.session.cwd
        if (!workspacePath) {
          ctx.prompt.setSection(SECTION_NAME, SECTION_ORDER, undefined)
          return decision
        }

        const filePath = resolve(workspacePath, fileName)
        let instructions = ""
        try {
          instructions = (await readFile(filePath, "utf8")).trim()
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code && IGNORED_READ_ERRORS.has(code)) {
            ctx.prompt.setSection(SECTION_NAME, SECTION_ORDER, undefined)
            return decision
          }
          throw error
        }

        ctx.prompt.setSection(
          SECTION_NAME,
          SECTION_ORDER,
          instructions
            ? `Workspace instructions from ${fileName}:\n${instructions}`
            : undefined,
        )
        return decision
      })

      return () => {
        dispose()
        ctx.prompt.setSection(SECTION_NAME, SECTION_ORDER, undefined)
      }
    }, "workspace instructions")
  },
}
