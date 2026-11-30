import type { Context } from "@deepseek-ai/cordis"
import type { JobOwner } from "../jobs/types.js"
import type { Tool } from "../types.js"
import { createBashTool } from "./bash.js"
import { createEditTool } from "./edit.js"
import { createGlobTool, createGrepTool, createListTool } from "./explore.js"
import { createReadTool } from "./read.js"
import { createWriteTool } from "./write.js"

function resolveJobOwner(ctx: Context): JobOwner | undefined {
  try {
    const agent = ctx.get("agent") as {
      session: { sessionId: string }
      status: "idle" | "running"
      inject: (text: string) => void
      followup: (text: string) => void
    } | undefined
    if (!agent) return undefined
    return {
      sessionId: agent.session.sessionId,
      get status() { return agent.status },
      inject: agent.inject.bind(agent),
      followup: agent.followup.bind(agent),
    }
  } catch {
    return undefined
  }
}

export function createBasicTools(ctx?: Context): Record<string, Tool> {
  const tools = [
    createReadTool(),
    createWriteTool(),
    createEditTool(),
    createListTool(),
    createGlobTool(),
    createGrepTool(),
    createBashTool(
      ctx?.jobs,
      ctx ? () => resolveJobOwner(ctx) : undefined,
    ),
  ]

  return Object.fromEntries(
    tools.map((tool) => [tool.schema.function.name, tool]),
  )
}

export const basicToolsPlugin = {
  name: "basic-tools",
  inject: ["toolRegistry", "prompt", "jobs"],

  apply(ctx: Context) {
    ctx.effect(() => {
      const disposers = Object.values(createBasicTools(ctx)).map((tool) =>
        ctx.toolRegistry.register(tool),
      )
      const removeGuidelines = [
        ctx.prompt.guideline("Prefer read-only tools (list, glob, grep, read) over bash for exploring and inspecting files.", 100),
        ctx.prompt.guideline("Use read to examine files before editing; prefer edit for surgical replacements and write for new or full-file rewrites.", 101),
        ctx.prompt.guideline("Use bash for shell commands, builds, and running tests.", 102),
      ]

      return () => {
        for (const dispose of removeGuidelines.reverse()) dispose()
        for (const dispose of disposers.reverse()) dispose()
      }
    }, "basic tool registrations")
  },
}
