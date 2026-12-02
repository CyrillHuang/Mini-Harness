import type { Context } from "@deepseek-ai/cordis"
import type { SessionStartMode } from "./cli.js"
import { errorMessage } from "./core/utils.js"
import type { ProviderConfigService } from "./llm/providers.js"
import { syncSystemPromptSections } from "./prompt/system-prompt.js"
import type { TurnEndReason } from "./session/session.js"

export type HeadlessRunOptions = Readonly<{
  cwd: string
  prompt: string
  sessionMode: SessionStartMode
  sessionId?: string
  json: boolean
  /** 是否保留 CLI 临时覆盖的模型配置（为 true 时恢复历史会话不覆写当前 provider/model）。 */
  preserveModelOverride?: boolean
  stdout?: (chunk: string) => void
  stderr?: (chunk: string) => void
  signal?: AbortSignal
}>

export type HeadlessUsageTotals = Readonly<{
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
}>

export type HeadlessRunOutcome = Readonly<{
  exitCode: number
  ok: boolean
  sessionId: string
  finalText: string
  reason: TurnEndReason
  durationMs: number
  steps: number
  toolCalls: number
  compactions: number
  usage: HeadlessUsageTotals
}>

/** 若 stdin 来自管道或文件重定向，读取完整文本；交互式 TTY 直接返回 undefined。 */
export async function readPipedStdin(
  stream: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
): Promise<string | undefined> {
  if (stream.isTTY) return undefined
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString("utf8")
  return text.length > 0 ? text : undefined
}

/**
 * 无头非交互运行器（Headless）：
 * - 与 TUI 平级，直接复用同一个 AgentRuntime、工具链、权限策略、沙箱与持久化 Session；
 * - 不挂载 TuiPlugin，因此遇到人工审批请求时 approval/request waterfall 自动走 fail-closed ("unavailable")；
 * - 通过 Cordis 事件总线订阅实时事件，支持纯文本输出或 --json NDJSON 结构化事件流。
 */
export async function runHeadless(
  ctx: Context,
  options: HeadlessRunOptions,
): Promise<HeadlessRunOutcome> {
  const writeOut = options.stdout ?? ((chunk: string) => { process.stdout.write(chunk) })
  const writeErr = options.stderr ?? ((chunk: string) => { process.stderr.write(chunk) })
  const emitJson = (event: Record<string, unknown>) => {
    if (!options.json) return
    writeOut(JSON.stringify({ ...event, time: Date.now() }) + "\n")
  }

  const workspaceRegistry = ctx.get("workspaceRegistry") as
    | { create?: (cwd: string) => { path: string } }
    | undefined
  const workspacePath = workspaceRegistry?.create
    ? workspaceRegistry.create(options.cwd).path
    : options.cwd

  const { session, resumed } = await resolveHeadlessSession(
    ctx,
    workspacePath,
    options.sessionMode,
    options.sessionId,
  )

  const providers = ctx.get("providers") as ProviderConfigService | undefined
  if (providers) {
    if (resumed && !options.preserveModelOverride) {
      const applied = providers.applySessionModel(session.modelConfig())
      ctx.agent.setProvider(applied.status.id)
    } else {
      ctx.agent.setProvider(providers.activeProvider)
    }
    const active = providers.getProvider(providers.activeProvider)
    if (!active.hasApiKey) {
      const message =
        `Provider "${active.id}" has no API key configured. Run interactive mode and use /provider first.`
      const reason: TurnEndReason = { kind: "error", error: message }
      if (options.json) {
        emitJson({ type: "result", ok: false, exitCode: 2, sessionId: session.sessionId, finalText: "", reason })
      } else {
        writeErr(`error: ${message}\n`)
      }
      return {
        exitCode: 2,
        ok: false,
        sessionId: session.sessionId,
        finalText: "",
        reason,
        durationMs: 0,
        steps: 0,
        toolCalls: 0,
        compactions: 0,
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
      }
    }
    await session.recordModel(active.id, active.model || undefined, active.effort)
  }

  await syncSystemPromptSections(ctx)

  const activeProviderStatus = providers?.getProvider(providers.activeProvider)
  emitJson({
    type: "session",
    sessionId: session.sessionId,
    cwd: workspacePath,
    resumed,
    ...(activeProviderStatus
      ? {
          provider: activeProviderStatus.id,
          model: activeProviderStatus.model,
          effort: activeProviderStatus.effort,
        }
      : {}),
  })

  let toolCalls = 0
  let compactions = 0
  const disposers = [
    ctx.on("agent/turn-start", ({ turn }) => {
      emitJson({ type: "turn_start", turn })
    }),
    ctx.on("tool/call", (execution) => {
      toolCalls += 1
      emitJson({
        type: "tool_call",
        callId: execution.id,
        name: execution.name,
        arguments: execution.arguments,
      })
    }),
    ctx.on("tools/result", (call, result) => {
      emitJson({
        type: "tool_result",
        callId: call.id,
        name: call.name,
        isError: result.isError,
        text: result.text,
      })
    }),
    ctx.on("agent/compaction-start", ({ trigger, shadowedCount }) => {
      emitJson({ type: "compaction_start", trigger, shadowedCount })
    }),
    ctx.on("agent/compaction-end", ({ trigger, shadowedCount, beforeTokens, afterTokens, error }) => {
      if (!error) compactions += 1
      emitJson({
        type: "compaction_end",
        trigger,
        shadowedCount,
        beforeTokens,
        ...(afterTokens !== undefined ? { afterTokens } : {}),
        ...(error !== undefined ? { error } : {}),
      })
    }),
    ctx.on("approval/decided", (request, outcome) => {
      emitJson({
        type: "approval_decided",
        callId: request.callId,
        toolName: request.toolName,
        outcome,
        reason: request.reason,
      })
    }),
    ctx.on("agent/error", ({ turn, step, error }) => {
      emitJson({ type: "error", turn, step, error: errorMessage(error) })
    }),
    ctx.on("agent/turn-end", ({ turn, reason }) => {
      emitJson({ type: "turn_end", turn, reason })
    }),
  ]

  const onAbort = () => {
    ctx.agent.cancel("signal received")
  }
  options.signal?.addEventListener("abort", onAbort, { once: true })

  const entryCountBefore = session.entries().length
  const startedAt = Date.now()
  let finalText = ""
  let reason: TurnEndReason

  try {
    const run = await ctx.agent.run({ userText: options.prompt })
    finalText = run.finalText
    reason = run.reason
  } catch (error) {
    reason = { kind: "error", error: errorMessage(error) }
  } finally {
    options.signal?.removeEventListener("abort", onAbort)
    for (const dispose of disposers.reverse()) dispose()
  }

  const durationMs = Date.now() - startedAt
  const addedEntries = session.entries().slice(entryCountBefore)
  const { steps, usage } = summarizeAddedEntries(addedEntries)
  const ok = reason.kind === "completed"
  const exitCode = ok ? 0 : 1
  const contextUsage = ctx.agent.contextUsage()

  if (options.json) {
    emitJson({
      type: "result",
      ok,
      exitCode,
      sessionId: session.sessionId,
      finalText,
      reason,
      durationMs,
      steps,
      toolCalls,
      compactions,
      usage,
      contextUsage: {
        usedTokens: contextUsage.usedTokens,
        contextWindow: contextUsage.contextWindow,
        ratio: contextUsage.ratio,
        ...(contextUsage.cacheHitRatio !== undefined
          ? { cacheHitRatio: contextUsage.cacheHitRatio }
          : {}),
      },
    })
  } else {
    if (finalText.length > 0) {
      writeOut(finalText.endsWith("\n") ? finalText : `${finalText}\n`)
    }
    if (!ok) {
      writeErr(`${formatFailureReason(reason)}\n`)
    }
  }

  return {
    exitCode,
    ok,
    sessionId: session.sessionId,
    finalText,
    reason,
    durationMs,
    steps,
    toolCalls,
    compactions,
    usage,
  }
}

async function resolveHeadlessSession(
  ctx: Context,
  cwd: string,
  mode: SessionStartMode,
  sessionId?: string,
) {
  if (mode === "resume") {
    if (!sessionId) throw new Error("Headless resume requires a session ID")
    const session = await ctx.sessions.restore(sessionId)
    return { session, resumed: true }
  }

  if (mode === "continue") {
    const summaries = await ctx.sessions.list(cwd)
    const latest = summaries[0]
    if (latest) {
      const session = await ctx.sessions.restore(latest.id)
      return { session, resumed: true }
    }
  }

  const session = ctx.sessions.create({
    cwd,
    name: process.env.MINI_AGENT_SESSION_NAME,
  })
  ctx.sessions.select(session.sessionId)
  return { session, resumed: false }
}

function summarizeAddedEntries(entries: readonly ReturnType<Context["agent"]["session"]["entries"]>[number][]): {
  steps: number
  usage: HeadlessUsageTotals
} {
  let steps = 0
  let inputTokens = 0
  let cachedInputTokens = 0
  let outputTokens = 0
  let totalTokens = 0

  for (const entry of entries) {
    if (entry.type !== "assistant/message") continue
    steps += 1
    const u = entry.data.usage
    if (!u) continue
    inputTokens += u.inputTokens ?? 0
    cachedInputTokens += u.cachedInputTokens ?? 0
    outputTokens += u.outputTokens ?? 0
    totalTokens += u.totalTokens ?? ((u.inputTokens ?? 0) + (u.outputTokens ?? 0))
  }

  return {
    steps,
    usage: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
  }
}

function formatFailureReason(reason: TurnEndReason): string {
  if (reason.kind === "error") return `error: ${reason.error}`
  if (reason.kind === "aborted" || reason.kind === "blocked") {
    return `${reason.kind}: ${reason.reason}`
  }
  if (reason.kind === "max-tokens") return "stopped: output token limit reached."
  return `stopped: ${reason.kind}`
}
