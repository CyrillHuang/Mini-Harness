import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import type { JobOwner } from "../jobs/types.js"
import type { Tool } from "../types.js"
import { createBashTool } from "./bash.js"
import {
  applyEditsToText,
  buildUnifiedDiff,
  formatFileMutationResult,
  parseEditOperations,
} from "./diff.js"
import { createEditTool } from "./edit.js"
import { createGlobTool, createGrepTool, createListTool } from "./explore.js"
import { FileStateTracker } from "./file-tracker.js"
import type { ApprovalRequest } from "./permission.js"
import { createReadTool } from "./read.js"
import { createWriteTool } from "./write.js"

const APPROVAL_DIFF_MAX_LINES = 40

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

export type BasicToolProfile = "full" | "read-only"

export type BasicToolsPluginOptions = {
  profile?: BasicToolProfile
}

export function createBasicTools(
  ctx?: Context,
  tracker = new FileStateTracker(ctx),
  profile: BasicToolProfile = "full",
): Record<string, Tool> {
  const tools: Tool[] = [
    createReadTool(tracker),
    createListTool(),
    createGlobTool(),
    createGrepTool(),
  ]
  if (profile === "full") {
    tools.push(
      createWriteTool(tracker),
      createEditTool(tracker),
      createBashTool(
        ctx?.jobs,
        ctx ? () => resolveJobOwner(ctx) : undefined,
      ),
    )
  }

  return Object.fromEntries(
    tools.map((tool) => [tool.schema.function.name, tool]),
  )
}

export const basicToolsPlugin = {
  name: "basic-tools",
  inject: ["toolRegistry", "prompt", "jobs", "approval"],

  apply(ctx: Context, options: BasicToolsPluginOptions = {}) {
    const profile = options.profile ?? "full"
    ctx.effect(() => {
      const tracker = new FileStateTracker(ctx)
      const disposers = Object.values(createBasicTools(ctx, tracker, profile)).map((tool) =>
        ctx.toolRegistry.register(tool),
      )

      // 仅在 full 模式下挂载写文件守卫与 Diff 预览钩子；read-only 模式下物理不存在写工具。
      const disposeGuard = profile === "full"
        ? ctx.toolRegistry.registerGuard(async (execution, args) => {
            if (execution.name !== "write" && execution.name !== "edit") return undefined
            const pathArg = typeof args.path === "string" ? args.path : undefined
            if (!pathArg) return undefined

            const baseCwd = execution.cwd ?? process.cwd()
            const filePath = resolve(baseCwd, pathArg)

            if (execution.name === "edit") {
              const parsedOps = parseEditOperations(args)
              if (!parsedOps.ok) return parsedOps.error

              let content: string
              try {
                content = await readFile(filePath, "utf8")
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                  return `File not found: ${pathArg}`
                }
                return undefined
              }

              const stateErr = tracker.validateBeforeModify(filePath, pathArg, content)
              if (stateErr) return stateErr

              const applied = applyEditsToText(content, parsedOps.operations)
              return applied.ok ? undefined : applied.error
            }

            // write：新建文件直接放行；覆盖已有文件必须先 read 且内容未被外部修改。
            let existing: string | undefined
            try {
              existing = await readFile(filePath, "utf8")
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
              return undefined
            }
            return tracker.validateBeforeModify(filePath, pathArg, existing)
          })
        : () => {}

      // 在人工审批弹窗前自动注入 write / edit 的结构化 Unified Diff 预览。
      const disposeApprovalPreview = profile === "full"
        ? ctx.on(
            "approval/request",
            async (request: ApprovalRequest, next: () => Promise<unknown>) => {
              if (!request.previewDiff && (request.toolName === "edit" || request.toolName === "write")) {
                const sessionCwd = resolveSessionCwd(ctx)
                request.previewDiff = await buildApprovalPreviewDiff(
                  request.toolName,
                  request.arguments,
                  sessionCwd,
                )
              }
              return next()
            },
          )
        : () => {}

      const removeGuidelines = profile === "read-only"
        ? [
            ctx.prompt.guideline(
              "You are running in read-only explore mode. Batch parallel list/glob/grep/read calls, avoid re-reading files you already inspected or summarized, and return a concise, evidence-backed report as soon as you have enough facts.",
              100,
            ),
          ]
        : [
            ctx.prompt.guideline("Prefer read-only tools (list, glob, grep, read) over bash for exploring and inspecting files.", 100),
            ctx.prompt.guideline("Use read to examine files before modifying them with edit or write; prefer edit (single or edits[]) for surgical replacements and write for new or full-file rewrites.", 101),
            ctx.prompt.guideline("Use bash for shell commands, builds, and running tests.", 102),
          ]

      return () => {
        disposeApprovalPreview()
        disposeGuard()
        for (const dispose of removeGuidelines.reverse()) dispose()
        for (const dispose of disposers.reverse()) dispose()
      }
    }, "basic tool registrations")
  },
}

function resolveSessionCwd(ctx: Context): string {
  try {
    const sessions = ctx.get("sessions") as {
      currentOrUndefined?: () => { cwd?: string } | undefined
    } | undefined
    return sessions?.currentOrUndefined?.()?.cwd ?? process.cwd()
  } catch {
    return process.cwd()
  }
}

async function buildApprovalPreviewDiff(
  toolName: string,
  rawArgs: string | undefined,
  cwd: string,
): Promise<string | undefined> {
  if (!rawArgs) return undefined
  let args: Record<string, unknown>
  try {
    args = JSON.parse(rawArgs) as Record<string, unknown>
  } catch {
    return undefined
  }
  const pathArg = typeof args.path === "string" ? args.path : undefined
  if (!pathArg) return undefined
  const filePath = resolve(cwd, pathArg)

  try {
    if (toolName === "edit") {
      const parsedOps = parseEditOperations(args)
      if (!parsedOps.ok) return undefined
      const before = await readFile(filePath, "utf8")
      const applied = applyEditsToText(before, parsedOps.operations)
      if (!applied.ok) return undefined
      const diff = buildUnifiedDiff(pathArg, before, applied.updated, {
        maxOutputLines: APPROVAL_DIFF_MAX_LINES,
      })
      return formatFileMutationResult("Edited", pathArg, diff)
    }

    if (toolName === "write" && typeof args.content === "string") {
      let before: string | undefined
      try {
        before = await readFile(filePath, "utf8")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
      }
      const diff = buildUnifiedDiff(pathArg, before, args.content, {
        maxOutputLines: APPROVAL_DIFF_MAX_LINES,
      })
      return formatFileMutationResult(
        before === undefined ? "Created" : "Updated",
        pathArg,
        diff,
      )
    }
  } catch {
    return undefined
  }
  return undefined
}
