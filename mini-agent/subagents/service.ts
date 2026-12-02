import { Service, type Context } from "@deepseek-ai/cordis"
import { errorMessage, positiveInteger } from "../core/utils.js"
import { emitSafelyFrom } from "../events.js"
import {
  installAgentRuntime,
  isolateAgentRuntime,
  type InstalledAgentRuntime,
} from "../agent/runtime.js"
import type { AgentRunResult } from "../agent/service.js"
import type { Session } from "../session/session.js"
import type { ApprovalService } from "../tools/approval.js"
import type { Message } from "../types.js"
import type {
  SessionLineage,
  SubagentMode,
  SubagentResult,
  SubagentRun,
  SubagentSetup,
  SubagentStopReason,
  SubagentToolError,
  SubagentTraceSnapshot,
} from "./types.js"

declare module "@deepseek-ai/cordis" {
  interface Context {
    subagents: SubagentService
  }

  interface Events {
    "subagent/update": (snapshot: SubagentTraceSnapshot) => void
  }
}

const DEFAULT_SUBAGENT_MAX_STEPS = 32
const DEFAULT_SUBAGENT_EFFORT = "medium" as const

export type SubagentServiceOptions = {
  maxDepth?: number
}

export type SubagentStartOptions = {
  prompt: string
  name?: string
  mode?: SubagentMode
  toolCallId?: string
  setup?: SubagentSetup
  signal?: AbortSignal
}

type ActiveRun = {
  controller: AbortController
  context: Context
  run: SubagentRun
}

type PendingStart = {
  controller: AbortController
  done: Promise<void>
}

/** 创建并管理进程内 one-shot 子 Agent。 */
export class SubagentService extends Service {
  static inject = ["llm"]

  readonly maxDepth: number
  private readonly active = new Map<string, ActiveRun>()
  private readonly pending = new Set<PendingStart>()
  private closed = false
  private closePromise?: Promise<void>

  constructor(ctx: Context, options: SubagentServiceOptions = {}) {
    super(ctx, "subagents")
    this.maxDepth = positiveInteger(options.maxDepth ?? 1, "maxDepth")
    ctx.effect(() => () => this.close(), "subagent runs")
  }

  /** 配置并启动一次前台子 Agent；setup 成功前不会创建子 Session。 */
  async start(
    parent: Context,
    options: SubagentStartOptions,
  ): Promise<SubagentRun> {
    this.assertOpen()
    if (options.prompt.trim().length === 0) {
      throw new Error("subagent prompt must not be empty")
    }
    options.signal?.throwIfAborted()

    const parentSession = parent.agent.session
    const cwd = parentSession.cwd
    if (!cwd) throw new Error("parent Session has no workspace")
    // 在进入子作用域前捕获父级具体的 ApprovalService 与父 Agent，避免 Cordis 重绑定到子服务。
    const parentApproval = parent.get("approval") as ApprovalService | undefined
    if (!parentApproval) throw new Error("parent approval service is unavailable")
    const parentAgent = parent.agent

    const lineage: SessionLineage = {
      parentSession: parentSession.sessionId,
      delegationDepth: parentSession.delegationDepth + 1,
    }
    if (lineage.delegationDepth > this.maxDepth) {
      throw new Error(`subagent delegation exceeds max depth ${this.maxDepth}`)
    }

    const mode: SubagentMode = options.mode ?? "worker"
    const childName = options.name?.trim() || (mode === "explore" ? "Explorer" : "Subagent")
    const controller = new AbortController()
    let removeExternalAbort = () => {}
    if (options.signal) {
      const onAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(options.signal?.reason ?? "parent aborted")
        }
      }
      options.signal.addEventListener("abort", onAbort, { once: true })
      removeExternalAbort = () => options.signal?.removeEventListener("abort", onAbort)
    }
    const pendingDone = Promise.withResolvers<void>()
    const pending: PendingStart = {
      controller,
      done: pendingDone.promise,
    }
    this.pending.add(pending)

    let runtime: InstalledAgentRuntime | undefined
    let published = false
    let removeApprovalProxy = () => {}
    let removeControllerAbort = () => {}
    try {
      const isolated = isolateAgentRuntime(parent)
      const subagentMaxSteps = parent.agent.options.maxSteps !== undefined
        ? Math.min(parent.agent.options.maxSteps, DEFAULT_SUBAGENT_MAX_STEPS)
        : DEFAULT_SUBAGENT_MAX_STEPS
      runtime = await installAgentRuntime(isolated, {
        ...parent.agent.options,
        maxSteps: subagentMaxSteps,
        effort: DEFAULT_SUBAGENT_EFFORT,
        enableDelegation: mode === "worker" && lineage.delegationDepth < this.maxDepth,
        toolProfile: mode === "explore" ? "read-only" : "full",
      })
      const child = runtime.context
      if (mode === "worker") {
        child.agent.forwardUndoTo(parentAgent)
      }

      // 子 Agent 通过 parentApproval.ask 转发审批到父级 UI，
      // 既支持并发请求、不会重入，也不会在父会话重复写入 approval/decided。
      const forwardingCallIds = new Set<string>()
      removeApprovalProxy = child.on(
        "approval/request",
        async (request, next) => {
          if (forwardingCallIds.has(request.callId)) return next()
          forwardingCallIds.add(request.callId)
          try {
            return await parentApproval.ask(
              { ...request, subagentName: request.subagentName ?? childName },
              controller.signal,
            )
          } finally {
            forwardingCallIds.delete(request.callId)
          }
        },
      )

      const onControllerAbort = () => {
        child.agent.cancel(controller.signal.reason ?? "subagent aborted")
      }
      controller.signal.addEventListener("abort", onControllerAbort, { once: true })
      removeControllerAbort = () => controller.signal.removeEventListener("abort", onControllerAbort)

      await options.setup?.(child, controller.signal)
      controller.signal.throwIfAborted()
      this.assertOpen()

      const session = child.sessions.create({
        cwd,
        name: childName,
        lineage,
      })
      child.sessions.select(session.sessionId)

      // 父 Session 持有 child 的持久化目录记录；setup 失败不会留下可发现的 child。
      await parentSession.append({
        type: "subagent/catalog",
        data: {
          childSessionId: session.sessionId,
          mode: "one-shot",
          name: session.sessionName,
          delegationDepth: lineage.delegationDepth,
          createdAt: Date.now(),
          ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
        },
      })

      // 再次检查中止与关闭状态，避免在 append 等待期间出现僵尸子 Agent。
      if (controller.signal.aborted || this.closed) {
        await parentSession.append({
          type: "subagent/settled",
          data: {
            childSessionId: session.sessionId,
            stopReason: "aborted",
            finishedAt: Date.now(),
          },
        }).catch(() => undefined)
        controller.signal.throwIfAborted()
        this.assertOpen()
      }

      // 将子 Agent 内部进展以不可变快照实时转发给父级 UI（如 TUI 展开视图）。
      let pendingText = ""
      let lastAssistantSeq = -1
      const emitTrace = (
        status: "running" | SubagentStopReason,
        extraMessages?: readonly Message[],
        error?: string,
      ) => {
        const entries = session.entries()
        const latestAssistantSeq = [...entries]
          .reverse()
          .find((entry) => entry.type === "assistant/message")?.seq
        if (latestAssistantSeq !== undefined && latestAssistantSeq > lastAssistantSeq) {
          pendingText = ""
          lastAssistantSeq = latestAssistantSeq
        }
        const startedToolIds = entries
          .filter((entry) => entry.type === "tool/call")
          .map((entry) => entry.data.id)
        const baseMessages = session.messages()
        const messages = extraMessages ? [...baseMessages, ...extraMessages] : baseMessages
        emitSafelyFrom(this.ctx, this, "subagent/update", Object.freeze({
          parentSessionId: parentSession.sessionId,
          childSessionId: session.sessionId,
          ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
          name: session.sessionName,
          mode,
          status,
          messages,
          pendingText: status === "running" ? pendingText : "",
          startedToolIds,
          ...(error ? { error } : {}),
        }))
      }
      const traceDisposers = [
        child.on("agent/assistant-delta", (delta) => {
          if (delta.text) {
            pendingText += delta.text
            emitTrace("running")
          }
        }),
        child.on("agent/assistant-attempt-discard", () => {
          pendingText = ""
          emitTrace("running")
        }),
        child.on("tool/call", () => {
          emitTrace("running")
        }),
        child.on("tools/result", (call, result) => {
          const alreadyLogged = session.messages().some(
            (message) => message.role === "tool" && message.toolCallId === call.id,
          )
          emitTrace(
            "running",
            alreadyLogged
              ? undefined
              : [{ role: "tool", toolCallId: call.id, text: result.text, isError: result.isError }],
          )
        }),
      ]
      emitTrace("running")

      let cleaned = false
      const cleanup = async (): Promise<void> => {
        if (cleaned) return
        cleaned = true
        for (const dispose of traceDisposers.reverse()) dispose()
        removeExternalAbort()
        removeApprovalProxy()
        removeControllerAbort()
        this.active.delete(session.sessionId)
        await disposeChild(runtime)
      }
      const result = this.runOnce(
        child,
        session.sessionId,
        options.prompt,
        parentSession,
        cleanup,
        (finalResult) => emitTrace(finalResult.stopReason, undefined, finalResult.error),
      )
      const run: SubagentRun = Object.freeze({
        id: session.sessionId,
        result,
        async dispose() {
          if (!controller.signal.aborted) controller.abort("subagent disposed")
          child.agent.cancel("subagent disposed")
          await result
        },
      })
      this.active.set(session.sessionId, { controller, context: child, run })
      published = true
      return run
    } catch (error) {
      if (!controller.signal.aborted) controller.abort("subagent setup failed")
      removeApprovalProxy()
      removeControllerAbort()
      try {
        await disposeChild(runtime)
      } catch (disposeError) {
        throw new AggregateError(
          [error, disposeError],
          "Subagent setup and cleanup both failed",
        )
      }
      throw error
    } finally {
      this.pending.delete(pending)
      pendingDone.resolve()
      if (!published) removeExternalAbort()
    }
  }

  /** 停止所有 setup 或运行中的子 Agent，并等待它们收敛。 */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    for (const item of this.pending) item.controller.abort("subagent service closed")
    for (const item of this.active.values()) {
      item.controller.abort("subagent service closed")
      item.context.agent.cancel("subagent service closed")
    }
    this.closePromise = Promise.allSettled([
      ...[...this.pending].map(({ done }) => done),
      ...[...this.active.values()].map(({ run }) => run.result),
    ]).then(() => undefined)
    return this.closePromise
  }

  private async runOnce(
    child: Context,
    childSessionId: string,
    prompt: string,
    parentSession: Session,
    cleanup: () => Promise<void>,
    onSettled?: (result: SubagentResult) => void,
  ): Promise<SubagentResult> {
    let result: SubagentResult
    try {
      result = normalizeResult(
        childSessionId,
        await child.agent.run({ userText: prompt }),
      )
    } catch (error) {
      result = {
        childSessionId,
        finalText: "",
        stopReason: "error",
        error: errorMessage(error),
        toolErrors: [],
      }
    }

    onSettled?.(result)

    let settlementError: unknown
    try {
      await parentSession.append({
        type: "subagent/settled",
        data: {
          childSessionId,
          stopReason: result.stopReason,
          finishedAt: Date.now(),
        },
      })
    } catch (error) {
      settlementError = error
    }

    try {
      await cleanup()
    } catch (error) {
      return {
        childSessionId,
        finalText: result.finalText,
        stopReason: "error",
        error: [
          result.error,
          settlementError ? `settlement failed: ${errorMessage(settlementError)}` : undefined,
          `cleanup failed: ${errorMessage(error)}`,
        ].filter(Boolean).join("; "),
        toolErrors: result.toolErrors,
      }
    }

    if (settlementError) {
      return {
        childSessionId,
        finalText: result.finalText,
        stopReason: "error",
        error: [
          result.error,
          `settlement failed: ${errorMessage(settlementError)}`,
        ].filter(Boolean).join("; "),
        toolErrors: result.toolErrors,
      }
    }

    return result
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Subagent service is closed")
  }
}

function normalizeResult(
  childSessionId: string,
  result: AgentRunResult,
): SubagentResult {
  // 从完整事件日志（而非压缩后的 surface）提取所有工具失败，避免压缩丢弃错误证据。
  const toolErrors: SubagentToolError[] = result.session.entries().flatMap((entry) =>
    entry.type === "tool/result" && entry.data.isError
      ? [{ toolCallId: entry.data.toolCallId, text: entry.data.text }]
      : [],
  )
  return {
    childSessionId,
    finalText: result.finalText,
    stopReason: result.reason.kind,
    ...(result.reason.kind === "completed" && result.reason.stepBudgetReached
      ? { stepBudgetReached: true }
      : {}),
    ...(result.reason.kind === "error" ? { error: result.reason.error } : {}),
    toolErrors,
  }
}

async function disposeChild(
  runtime?: InstalledAgentRuntime,
): Promise<void> {
  await runtime?.dispose()
}
