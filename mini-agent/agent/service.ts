import { Service, type Context } from "@deepseek-ai/cordis"
import { errorMessage, readPositiveIntEnv } from "../core/utils.js"
import { emitSafelyFrom } from "../events.js"
import { Inbox, type InboxTarget } from "./inbox.js"
import {
  type CompactionResult,
  type Session,
  type TurnEndReason,
} from "../session/session.js"
import { TurnUndoTracker } from "../session/undo.js"
import type {
  CompactionPlan,
  CompactionPolicy,
} from "../session/compaction.js"
import type { LlmCallOptions, LlmModelInfo, ReasoningEffort } from "../llm/service.js"
import {
  normalizeLlmError,
  type LlmFailure,
} from "../llm/errors.js"
import {
  applyToolOutputPruning,
  selectToolOutputsToPrune,
} from "../session/tool-pruning.js"
import {
  createUsageAnchoredTokenMeter,
  type RequestEnvelope,
  type TokenMeter,
  type UsageAnchoredTokenMeter,
} from "../session/token-meter.js"
import type { AssistantReply, LlmDelta, Message, ToolCall, UserMessage } from "../types.js"
import type { ToolExecutionResult } from "../types.js"
import {
  createOrderedCommitter,
  scheduleToolCalls,
  type ToolCompletion,
} from "../tools/scheduler.js"

declare module "@deepseek-ai/cordis" {
  interface Context {
    agent: AgentPlugin
  }

  interface Events {
    "agent/pre-step": (
      payload: {
        messages: UserMessage[]
        turn: number
        step: number
        signal: AbortSignal
      },
      next: () => Promise<PreStepDecision>,
    ) => Promise<PreStepDecision>
    "agent/error": (payload: {
      turn: number
      step: number
      error: unknown
    }) => void
    "agent/request-error": (
      payload: {
        turn: number
        step: number
        failure: LlmFailure
        signal: AbortSignal
        retryCount: number
        envelope: RequestEnvelope
      },
      next: () => Promise<RequestErrorAction>,
    ) => Promise<RequestErrorAction>
    "agent/assistant-delta": (delta: LlmDelta) => void
    "agent/assistant-attempt-discard": (payload: {
      turn: number
      step: number
    }) => void
    "agent/user-input": (payload: {
      sessionId: string
    }) => void
    "agent/turn-start": (payload: {
      turn: number
    }) => void
    "agent/turn-end": (payload: {
      turn: number
      reason: TurnEndReason
    }) => void
    "agent/steer-applied": (payload: {
      turn: number
      step: number
      texts: readonly string[]
    }) => void
    "agent/compaction-start": (payload: {
      trigger: CompactionPlan["trigger"]
      shadowedCount: number
    }) => void
    "agent/compaction-end": (payload: {
      trigger: CompactionPlan["trigger"]
      shadowedCount: number
      beforeTokens: number
      afterTokens?: number
      error?: string
    }) => void
  }
}

type Phase =
  | { kind: "idle" }
  | {
      kind: "running"
      abort: AbortController
      turn: number
      step: number
    }

type RunningPhase = Extract<Phase, { kind: "running" }>

export type PreStepDecision =
  | { kind: "enter"; messages: UserMessage[] }
  | { kind: "reject"; reason: string }

export type RequestErrorAction = { kind: "retry" } | undefined

type StepResult = Extract<
  TurnEndReason,
  { kind: "completed" | "max-tokens" }
> | null

export type AgentRunOptions = {
  userText?: string
}

export type AgentOptions = {
  provider: string
  effort?: ReasoningEffort
  maxSteps?: number
  maxParallelTools?: number
  compaction?: AgentCompactionOptions
}

export type ContextUsageSnapshot = Readonly<{
  provider: string
  model: string
  effort?: string
  approvalMode?: string
  sandboxLabel?: string
  usedTokens: number
  contextWindow: number
  ratio: number
  baselineKind: "estimated" | "usage"
  cacheHitRatio?: number
}>

export type AgentCompactionOptions = {
  enabled?: boolean
  contextWindow?: number
  thresholdRatio?: number
  retainRatio?: number
  meter?: TokenMeter
}

export type AgentRunResult = {
  session: Session
  messages: Message[]
  finalText: string
  reason: TurnEndReason
}

export type ManualCompactionOutcome =
  | Readonly<{
      compacted: true
      result: CompactionResult
      beforeTokens: number
      afterTokens: number
      beforeMessages: number
      afterMessages: number
    }>
  | Readonly<{
      compacted: false
      reason: "empty" | "already-compacted" | "pending-tools"
    }>

export type UndoTurnOutcome =
  | Readonly<{
      undone: true
      turn: number
      userPrompt?: string
      restoredFiles: string[]
      untrackedBashCount: number
    }>
  | Readonly<{
      undone: false
      reason: "empty" | "running" | "compacted" | "missing-snapshot"
      turn?: number
    }>

const SUMMARY_SYSTEM_PROMPT = `You summarize conversation history for a later assistant turn.

Preserve:
- the user's goals, decisions, and constraints
- important facts and conclusions
- completed tool actions and relevant results
- unresolved tasks or pending questions as of the end of this excerpt

Note: this excerpt may cover only earlier history while newer messages remain intact after your summary.
Do not answer the user, call tools, or invent facts.
Return only a concise summary that can be used as context.`

const STEP_BUDGET_WRAPUP_MESSAGE: UserMessage = Object.freeze({
  role: "user",
  text: "[Step budget reached] Do not call any more tools. Synthesize and return the best possible final answer or status report based strictly on the evidence and progress gathered so far.",
})

/** Phase-1 工具输出裁剪至少需把占用压低到阈值下方 15% 窗口空间，避免边际裁剪反复击穿前缀 KV Cache。 */
const PRUNE_MIN_HEADROOM_RATIO = 0.15

export class AgentPlugin extends Service {
  static inject = ["llm", "toolRegistry", "prompt", "sessions"]

  private readonly context: Context
  readonly options: AgentOptions
  private readonly inbox = new Inbox()
  private phase: Phase = { kind: "idle" }
  private activityDone: Promise<void> = Promise.resolve()
  private readonly compactionEnabled: boolean
  private readonly explicitContextWindow?: number
  private readonly thresholdRatio: number
  private readonly retainRatio: number
  private readonly tokenMeter: TokenMeter
  private readonly usageMeter?: UsageAnchoredTokenMeter
  private readonly undoTracker = new TurnUndoTracker()
  private readonly prunedToolOutputs = new Map<string, { generation: number; ids: Set<string> }>()

  constructor(
    ctx: Context,
    options: AgentOptions = {
      provider: process.env.MINI_AGENT_PROVIDER ?? "qwen",
    },
  ) {
    super(ctx, "agent")
    this.context = ctx
    this.options = options
    const compaction = options.compaction
    this.compactionEnabled = compaction?.enabled ?? true
    this.explicitContextWindow = compaction?.contextWindow
    this.thresholdRatio = compaction?.thresholdRatio ?? 0.8
    this.retainRatio = compaction?.retainRatio ?? 0.2
    if (compaction?.meter) {
      this.tokenMeter = compaction.meter
      if ("recordUsage" in compaction.meter) {
        this.usageMeter = compaction.meter as UsageAnchoredTokenMeter
      }
    } else {
      const anchored = createUsageAnchoredTokenMeter()
      this.tokenMeter = anchored
      this.usageMeter = anchored
    }
    this.context.effect(
      () => this.context.on("agent/request-error", (payload, next) =>
        this.handleRequestError(payload, next)),
      "agent context overflow recovery",
    )
    this.context.effect(
      () => this.context.on("tools/execute", (exec, next) =>
        this.undoTracker.interceptToolExecute(
          exec,
          next,
          this.context.sessions.currentOrUndefined()?.cwd,
        )),
      "agent turn file undo snapshots",
    )
  }

  /** 将当前子 Agent 运行期的文件写入快照归并到父 Agent 的活跃 Turn 中。 */
  forwardUndoTo(parent: AgentPlugin): void {
    this.undoTracker.forwardTo(parent.undoTracker)
  }

  get status(): "idle" | "running" {
    return this.phase.kind
  }

  /** 返回当前由 SessionPlugin 选中的会话。 */
  get session(): Session {
    return this.context.sessions.current()
  }

  /** 空闲时切换当前使用的 LLM provider。 */
  setProvider(provider: string): void {
    if (this.phase.kind !== "idle") {
      throw new Error("Cannot switch provider while Agent is running")
    }
    this.options.provider = provider
  }

  /** Agent 的运行入口。 */
  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    if (options.userText !== undefined) {
      this.followup(options.userText)
      emitSafelyFrom(this.context, this, "agent/user-input", {
        sessionId: this.session.sessionId,
      })
    }

    await this.whenIdle()
    const messages = this.session.messages()
    return {
      session: this.session,
      messages,
      finalText: this.session.lastAssistantText(),
      reason: this.session.lastTurnEndReason() ?? { kind: "completed" },
    }
  }

  followup(text: string): void {
    this.send({ role: "user", text }, "next-turn", true)
  }

  steer(text: string): void {
    this.send({ role: "user", text }, "next-step", true)
  }

  inject(text: string): void {
    this.send({ role: "user", text }, "next-step", false)
  }

  /** 用当前模型生成压缩摘要，并执行 Session 的替换。 */
  async compact(
    plan: CompactionPlan,
    turn?: number | null,
    focus?: string,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const effectiveSignal = signal ?? (
      this.phase.kind === "running"
        ? this.phase.abort.signal
        : undefined
    )
    const beforeTokens = this.contextUsage().usedTokens
    emitSafelyFrom(this.context, this, "agent/compaction-start", {
      trigger: plan.trigger,
      shadowedCount: plan.shadowedSeqs.length,
    })
    try {
      const result = await this.session.compact(
        plan,
        (messages) => this.summarizeMessages(messages, effectiveSignal, focus),
        turn ?? (this.phase.kind === "running" ? this.phase.turn : null),
      )
      this.usageMeter?.reset()
      const afterTokens = this.contextUsage().usedTokens
      emitSafelyFrom(this.context, this, "agent/compaction-end", {
        trigger: plan.trigger,
        shadowedCount: plan.shadowedSeqs.length,
        beforeTokens,
        afterTokens,
      })
      return result
    } catch (error) {
      emitSafelyFrom(this.context, this, "agent/compaction-end", {
        trigger: plan.trigger,
        shadowedCount: plan.shadowedSeqs.length,
        beforeTokens,
        error: errorMessage(error),
      })
      throw error
    }
  }

  /** 手动触发整个当前可见上下文的压缩，支持附加保留重点说明。 */
  async compactNow(options: {
    focus?: string
    signal?: AbortSignal
  } = {}): Promise<ManualCompactionOutcome> {
    if (this.phase.kind !== "idle") {
      throw new Error("Cannot compact while Agent is running")
    }
    const messages = this.session.messages()
    if (messages.length === 0) {
      return { compacted: false, reason: "empty" }
    }
    const pairing = this.session.toolCallPairs()
    if (pairing.pendingCallSeqs.length > 0) {
      return { compacted: false, reason: "pending-tools" }
    }

    const assembly = this.context.prompt.assemble()
    const envelope = this.requestEnvelope(assembly.system, assembly.tools)
    const plan = this.session.planCompaction(
      "manual",
      this.currentCompactionPolicy(),
      this.tokenMeter,
      envelope,
    )
    if (!plan) {
      return { compacted: false, reason: "already-compacted" }
    }

    const beforeMessages = messages.length
    const beforeTokens = this.contextUsage(messages).usedTokens
    const focus = options.focus?.trim() || undefined
    const result = await this.compact(plan, null, focus, options.signal)
    const afterSurface = this.session.messages()
    const afterTokens = this.contextUsage(afterSurface).usedTokens
    return {
      compacted: true,
      result,
      beforeTokens,
      afterTokens,
      beforeMessages,
      afterMessages: afterSurface.length,
    }
  }

  /** 撤销最近一轮已完成的 Turn，并无损还原该轮 write / edit 改动的文件。 */
  async undoLastTurn(): Promise<UndoTurnOutcome> {
    if (this.phase.kind !== "idle") {
      return { undone: false, reason: "running" }
    }
    const session = this.session
    const inspection = session.inspectUndoableTurn()
    if (!inspection.canUndo) {
      return { undone: false, reason: inspection.reason }
    }

    const hasSnapshot = this.undoTracker.hasSnapshot(session.sessionId, inspection.turn)
    if (inspection.hadExternalMutations && !hasSnapshot) {
      return {
        undone: false,
        reason: "missing-snapshot",
        turn: inspection.turn,
      }
    }

    const restored = await this.undoTracker.restoreTurn(
      session.sessionId,
      inspection.turn,
      session.cwd,
    )

    await session.recordUndo(inspection.turn, restored.restoredFiles)
    this.usageMeter?.reset()

    return {
      undone: true,
      turn: inspection.turn,
      ...(inspection.userPrompt !== undefined ? { userPrompt: inspection.userPrompt } : {}),
      restoredFiles: restored.restoredFiles,
      untrackedBashCount: restored.untrackedBashCount,
    }
  }

  /** 返回当前会话的上下文 Token 占用快照（支持已校准锚点与实时增量估算）。 */
  contextUsage(overrideMessages?: readonly Message[]): ContextUsageSnapshot {
    const session = this.context.sessions.currentOrUndefined()
    const assembly = this.context.prompt.assemble()
    const envelope = this.requestEnvelope(assembly.system, assembly.tools, session?.sessionId)
    const policy = this.currentCompactionPolicy()
    const baseMessages = session ? this.viewMessages(session) : []
    this.ensureSessionUsageAnchor(session, baseMessages, envelope)
    const messages = overrideMessages ?? baseMessages

    // 只要当前 Turn 仍在运行（尚未写入 turn/end），本轮内思考一直保留在请求链中，
    // 避免在 assistant 写入与 tool/result 返回之间反复切换导致进度条上下跳动。
    const includeActiveReasoning =
      this.phase.kind === "running" && session?.interruptedActivity() !== undefined
    const measured = this.usageMeter
      ? this.usageMeter.measureDetails(messages, envelope, { includeActiveReasoning })
      : {
          totalTokens: this.tokenMeter.measure(messages, envelope),
          baselineKind: "estimated" as const,
        }

    let cacheHitRatio: number | undefined
    for (let i = baseMessages.length - 1; i >= 0; i -= 1) {
      const msg = baseMessages[i]
      if (msg?.role === "assistant" && msg.usage?.inputTokens && msg.usage.inputTokens > 0) {
        if (msg.usage.cachedInputTokens !== undefined) {
          cacheHitRatio = Math.max(0, Math.min(1, msg.usage.cachedInputTokens / msg.usage.inputTokens))
        }
        break
      }
    }

    const contextWindow = policy.contextWindow
    return Object.freeze({
      provider: envelope.provider,
      model: envelope.model,
      usedTokens: measured.totalTokens,
      contextWindow,
      ratio: contextWindow > 0 ? measured.totalTokens / contextWindow : 0,
      baselineKind: measured.baselineKind,
      ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
    })
  }

  /** 只调用模型生成摘要，不写入 Session；自动截断超大历史防止二次溢出。 */
  async summarizeMessages(
    messages: Message[],
    signal?: AbortSignal,
    focus?: string,
  ): Promise<string> {
    if (messages.length === 0) {
      throw new Error("Cannot summarize an empty message list")
    }

    signal?.throwIfAborted()
    const policy = this.currentCompactionPolicy()
    // 预留系统提示与输出预算，确保待摘要文本不会再次触发 CONTEXT_WINDOW_EXCEEDED。
    const maxChars = Math.max(2048, Math.floor(policy.contextWindow * 2.5))
    const transcriptText = truncateSummaryTranscript(
      formatSummaryTranscript(messages),
      maxChars,
    )
    const transcript: UserMessage[] = [{
      role: "user",
      text: transcriptText,
    }]
    const systemPrompt = focus?.trim()
      ? `${SUMMARY_SYSTEM_PROMPT}\n\nAdditional user focus instructions (prioritize preserving these details):\n${focus.trim()}`
      : SUMMARY_SYSTEM_PROMPT
    // 压缩摘要优先走静默流式（按 chunk 重置空闲超时，避免大历史摘要触碰非流式 120s 硬超时），
    // 并固定使用 medium 挡位兼顾摘要信息保真与响应速度。
    const summaryOptions: LlmCallOptions = { effort: "medium" }
    let replyText = ""
    let hasToolCalls = false
    if (this.context.llm.supportsStream(this.options.provider)) {
      for await (const delta of this.context.llm.stream(
        this.options.provider,
        transcript,
        [],
        signal,
        systemPrompt,
        summaryOptions,
      )) {
        signal?.throwIfAborted()
        if (delta.text) replyText += delta.text
        if (delta.toolCalls?.length) hasToolCalls = true
      }
    } else {
      const reply = await this.context.llm.request(
        this.options.provider,
        transcript,
        [],
        signal,
        systemPrompt,
        summaryOptions,
      )
      replyText = reply.text
      hasToolCalls = Boolean(reply.toolCalls?.length)
    }
    signal?.throwIfAborted()

    if (hasToolCalls) {
      throw new Error("Summary model returned tool calls")
    }

    const summary = replyText.trim()
    if (summary.length === 0) {
      throw new Error("Summary model returned empty text")
    }
    return summary
  }

  /** 请求停止当前活动；whenIdle 会等待活动收敛后返回。 */
  cancel(reason = "cancelled"): void {
    if (this.phase.kind === "running") this.phase.abort.abort(reason)
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    if (message.text.length === 0) {
      throw new Error("agent input must not be empty")
    }

    // 当前活动已中止时，输入不能再归属于旧 turn。
    const effectiveTarget =
      target === "next-step" &&
      this.phase.kind === "running" &&
      this.phase.abort.signal.aborted
        ? "next-turn"
        : target

    this.inbox.enqueue(effectiveTarget, message)

    if (wakeup) this.wakeDriver()
  }

  claim(target: InboxTarget): UserMessage[] {
    return this.inbox.claim(target)
  }

  pending(target?: InboxTarget): number {
    return this.inbox.pending(target)
  }

  /** 执行单步模型推理及对应工具调用（支持流式与非流式；allowTools=false 用于步数耗尽后的无工具收尾总结）。 */
  private async step(options: { allowTools?: boolean } = {}): Promise<StepResult> {
    if (this.phase.kind !== "running") {
      throw new Error("agent step requires a running phase")
    }

    const allowTools = options.allowTools ?? true
    const turn = this.phase.turn
    const step = this.phase.step
    this.phase.abort.signal.throwIfAborted()

    const assembly = this.context.prompt.assemble()
    // 步数耗尽收尾步也保持 system 与 tools 原样不变：
    // 1) 保留前缀缓存（system + tools schema 不变），同时保持供应商的工具解析器开启以避免裸吐原始调用标签
    // 2) 通过 tool_choice="none" + 尾部临时 user 提示（不落盘到 Session）强制纯文本汇总
    const tools = assembly.tools
    const system = assembly.system
    const trailingMessages: readonly UserMessage[] = allowTools ? [] : [STEP_BUDGET_WRAPUP_MESSAGE]
    const envelope = this.requestEnvelope(system, tools)
    const messages = await this.prepareMessages(system, tools)
    const { reply, sentMessages } = await this.requestReply(
      messages,
      tools,
      system,
      turn,
      step,
      {
        ...(allowTools ? {} : { toolChoice: "none" }),
        trailingMessages,
      },
    )
    this.phase.abort.signal.throwIfAborted()

    if (reply.usage?.inputTokens !== undefined) {
      this.usageMeter?.recordUsage({
        envelope,
        messages: sentMessages,
        inputTokens: reply.usage.inputTokens,
      })
    }

    // 先校验协议错误，避免把不可执行的残缺消息写入 Session 日志。
    if (reply.finishReason === "content_filter") {
      throw new Error("LLM stopped because of content filtering")
    }
    if (allowTools && reply.finishReason === "tool_calls" && !reply.toolCalls?.length) {
      throw new Error("LLM ended with tool_calls but returned no tool calls")
    }

    // 若因 max-tokens 截断或无工具收尾步返回了 toolCalls，剥离它们防止悬空 tool_call_id。
    const stripTools = (!allowTools || reply.finishReason === "length") && Boolean(reply.toolCalls?.length)
    const persistedReply: AssistantReply = stripTools
      ? {
          role: "assistant",
          text: reply.text,
          ...(reply.reasoning ? { reasoning: reply.reasoning } : {}),
          ...(reply.usage ? { usage: reply.usage } : {}),
          ...(reply.finishReason ? { finishReason: reply.finishReason } : {}),
        }
      : reply

    await this.session.append({
      type: "assistant/message",
      data: persistedReply,
      surfaceOp: "append",
    })

    if (persistedReply.finishReason === "length") return { kind: "max-tokens" }
    if (!allowTools || !persistedReply.toolCalls?.length) return { kind: "completed" }

    await this.executeToolCalls(persistedReply.toolCalls)

    return null
  }

  private prunedIdsFor(session: Session): Set<string> {
    const generation = session.surfaceGeneration()
    const cached = this.prunedToolOutputs.get(session.sessionId)
    if (cached && cached.generation === generation) {
      return cached.ids
    }
    if (cached) {
      this.prunedToolOutputs.delete(session.sessionId)
    }
    return new Set()
  }

  private viewMessages(session: Session): Message[] {
    return applyToolOutputPruning(session.messages(), this.prunedIdsFor(session))
  }

  private currentCompactionPolicy(): CompactionPolicy {
    const modelInfo = this.readModelInfo()
    return {
      contextWindow:
        this.explicitContextWindow ??
        modelInfo.contextWindow ??
        readPositiveIntEnv(process.env.MINI_AGENT_CONTEXT_WINDOW, 32768),
      thresholdRatio: this.thresholdRatio,
      retainRatio: this.retainRatio,
    }
  }

  /** 请求模型前先尝试工具输出裁剪（Observation Masking），压力仍超阈值再触发全量 LLM 压缩。 */
  private async prepareMessages(
    system: string,
    tools: ReturnType<typeof this.context.prompt.assemble>["tools"],
  ): Promise<Message[]> {
    const rawMessages = this.session.messages()
    const prunedIds = this.prunedIdsFor(this.session)
    const currentView = applyToolOutputPruning(rawMessages, prunedIds)
    if (!this.compactionEnabled) return currentView

    const envelope = this.requestEnvelope(system, tools)
    const policy = this.currentCompactionPolicy()
    this.ensureSessionUsageAnchor(this.session, currentView, envelope)

    const threshold = Math.floor(policy.contextWindow * policy.thresholdRatio)
    if (this.tokenMeter.measure(currentView, envelope) < threshold) {
      return currentView
    }

    // 阶段 1：优先裁剪受保护尾部之前的旧大段非错误工具输出，零额外 LLM 调用且不丢失已读文件线索。
    // 只有当裁剪能把上下文压低到阈值以下至少 15% 窗口余量时才接受，否则直接走全量压缩避免连环击穿 KV Cache。
    const pruneTarget = Math.max(
      0,
      threshold - Math.floor(policy.contextWindow * PRUNE_MIN_HEADROOM_RATIO),
    )
    const newlyPruned = selectToolOutputsToPrune(
      rawMessages,
      prunedIds,
      policy,
      this.tokenMeter,
      envelope,
    )
    if (newlyPruned.length > 0) {
      const candidateIds = new Set(prunedIds)
      for (const id of newlyPruned) candidateIds.add(id)
      const candidateView = applyToolOutputPruning(rawMessages, candidateIds)
      if (this.tokenMeter.measure(candidateView, envelope) <= pruneTarget) {
        this.prunedToolOutputs.set(this.session.sessionId, {
          generation: this.session.surfaceGeneration(),
          ids: candidateIds,
        })
        return candidateView
      }
    }

    // 阶段 2：裁剪仍不足以低于阈值时，降级执行全量 LLM 摘要压缩。
    const plan = this.session.planCompaction(
      "pressure",
      policy,
      this.tokenMeter,
      envelope,
    )
    if (!plan) return currentView

    await this.compact(plan)
    this.prunedToolOutputs.delete(this.session.sessionId)
    return this.session.messages()
  }

  private requestEnvelope(
    system: string,
    tools: ReturnType<typeof this.context.prompt.assemble>["tools"],
    sessionId = this.context.sessions.currentOrUndefined()?.sessionId,
  ): RequestEnvelope {
    const modelInfo = this.readModelInfo()
    return {
      ...(sessionId ? { sessionId } : {}),
      provider: modelInfo.provider,
      model: modelInfo.model,
      systemPrompt: system,
      toolsSchema: JSON.stringify(tools),
    }
  }

  /** 冷启动重开或 /resume 切回会话时，从持久化的最后一条 assistant.usage 重建内存校准锚点。 */
  private ensureSessionUsageAnchor(
    session: Session | undefined,
    baseMessages: readonly Message[],
    envelope: RequestEnvelope,
  ): void {
    if (!session || !this.usageMeter || this.usageMeter.hasAnchor(envelope)) return
    const savedModel = session.modelConfig()
    if (
      savedModel &&
      (savedModel.provider !== envelope.provider ||
        (savedModel.model !== undefined && savedModel.model !== envelope.model))
    ) {
      return
    }
    const replaceSeq = session.lastSurfaceReplaceSeq()
    const surfaceEntries = replaceSeq >= 0 ? session.surfaceEntries() : undefined
    for (let i = baseMessages.length - 1; i >= 0; i -= 1) {
      // 压缩保留的尾部消息携带的是压缩前的 inputTokens，绝不能拿来锚定压缩后的短上下文。
      if (surfaceEntries && (surfaceEntries[i]?.seq ?? -1) <= replaceSeq) {
        continue
      }
      const msg = baseMessages[i]
      if (
        msg?.role === "assistant" &&
        msg.usage?.inputTokens !== undefined &&
        msg.usage.inputTokens >= 0
      ) {
        this.usageMeter.recordUsage({
          envelope,
          messages: baseMessages.slice(0, i),
          inputTokens: msg.usage.inputTokens,
        })
        break
      }
    }
  }

  /** 请求失败时交给 waterfall 决定是否压缩后重试。 */
  private async requestReply(
    initialMessages: Message[],
    tools: ReturnType<typeof this.context.prompt.assemble>["tools"],
    system: string,
    turn: number,
    step: number,
    options: {
      toolChoice?: LlmCallOptions["toolChoice"]
      trailingMessages?: readonly UserMessage[]
    } = {},
  ): Promise<{ reply: AssistantReply; sentMessages: Message[] }> {
    if (this.phase.kind !== "running") {
      throw new Error("agent request requires a running phase")
    }

    const trailing = options.trailingMessages ?? []
    const withTrailing = (base: Message[]): Message[] =>
      trailing.length > 0 ? [...base, ...trailing] : base

    let messages = withTrailing(initialMessages)
    let retryCount = 0
    const callOptions: LlmCallOptions | undefined =
      this.options.effort !== undefined || options.toolChoice !== undefined
        ? {
            ...(this.options.effort !== undefined ? { effort: this.options.effort } : {}),
            ...(options.toolChoice !== undefined ? { toolChoice: options.toolChoice } : {}),
          }
        : undefined
    while (true) {
      try {
        const reply = this.context.llm.supportsStream(this.options.provider)
          ? await this.streamReply(messages, tools, system, callOptions)
          : await this.context.llm.request(
              this.options.provider,
              messages,
              tools,
              this.phase.abort.signal,
              system,
              callOptions,
            )
        return { reply, sentMessages: messages }
      } catch (error) {
        // 流式请求可能已经显示了部分 delta；失败后这些内容不属于最终回复。
        emitSafelyFrom(
          this.context,
          this,
          "agent/assistant-attempt-discard",
          { turn, step },
        )
        if (this.phase.abort.signal.aborted) throw error
        const failure = normalizeLlmError(error).failure
        const action = await this.context.waterfall(
          this,
          "agent/request-error",
          {
            turn,
            step,
            failure,
            signal: this.phase.abort.signal,
            retryCount,
            envelope: this.requestEnvelope(system, tools),
          },
          async (): Promise<RequestErrorAction> => undefined,
        )
        this.phase.abort.signal.throwIfAborted()
        if (action?.kind !== "retry") throw normalizeLlmError(error)
        retryCount += 1
        messages = withTrailing(this.session.messages())
      }
    }
  }

  /** Provider 确认上下文超限时，压缩 surface 并允许当前请求重试一次。 */
  private async handleRequestError(
    payload: {
      turn: number
      step: number
      failure: LlmFailure
      signal: AbortSignal
      retryCount: number
      envelope: RequestEnvelope
    },
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    if (
      payload.failure.code !== "CONTEXT_WINDOW_EXCEEDED" ||
      payload.signal.aborted ||
      !this.compactionEnabled ||
      payload.retryCount >= 1
    ) return next()

    const plan = this.session.planCompaction(
      "context-overflow",
      this.currentCompactionPolicy(),
      this.tokenMeter,
      payload.envelope,
    )
    if (!plan) return next()

    const generation = this.session.surfaceGeneration()
    try {
      await this.compact(plan, payload.turn)
    } catch {
      // 替换可能已落地，摘要收尾失败不能撤销这次有效缩减。
      if (this.session.surfaceGeneration() <= generation) return next()
    }
    if (this.session.surfaceGeneration() <= generation) return next()
    return { kind: "retry" }
  }

  private readModelInfo(): LlmModelInfo {
    try {
      return this.context.llm.modelInfo(this.options.provider)
    } catch {
      return { provider: this.options.provider, model: this.options.provider }
    }
  }

  /** 累积流式增量，结束后还原成完整回复。 */
  private async streamReply(
    messages: Message[],
    tools: ReturnType<typeof this.context.prompt.assemble>["tools"],
    system: string,
    callOptions?: LlmCallOptions,
  ): Promise<AssistantReply> {
    if (this.phase.kind !== "running") {
      throw new Error("stream reply requires a running phase")
    }
    const signal = this.phase.abort.signal
    let text = ""
    let reasoning = ""
    let usage: AssistantReply["usage"]
    let finishReason: string | undefined
    const toolCalls = new Map<number, ToolCall>()

    for await (const delta of this.context.llm.stream(
      this.options.provider,
      messages,
      tools,
      signal,
      system,
      callOptions,
    )) {
      signal.throwIfAborted()
      emitSafelyFrom(this.context, this, "agent/assistant-delta", delta)
      if (delta.text) {
        text += delta.text
      }
      if (delta.reasoning) {
        reasoning += delta.reasoning
      }
      if (hasUsageValues(delta.usage)) usage = delta.usage
      if (delta.finishReason) finishReason = delta.finishReason
      for (const part of delta.toolCalls ?? []) {
        const current = toolCalls.get(part.index) ?? {
          id: "",
          name: "",
          arguments: "",
        }
        toolCalls.set(part.index, {
          id: mergeStreamingField(current.id, part.id),
          name: mergeStreamingField(current.name, part.name),
          arguments: current.arguments + (part.arguments ?? ""),
        })
      }
    }

    const orderedToolCalls = [...toolCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, call]) => call)
    return {
      role: "assistant",
      text,
      ...(reasoning.length > 0 ? { reasoning } : {}),
      ...(orderedToolCalls.length ? { toolCalls: orderedToolCalls } : {}),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    }
  }

  /** 按模型顺序记录工具调用。 */
  private async recordToolCall(call: ToolCall): Promise<void> {
    if (this.phase.kind !== "running") {
      throw new Error("tool call requires a running phase")
    }

    const execution = Object.freeze({
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    })
    await this.session.append({ type: "tool/call", data: execution })
    emitSafelyFrom(this.context, this, "tool/call", execution)
  }

  /** 按模型顺序把一个完成结果写入 Session。 */
  private async commitToolResult(
    completion: ToolCompletion<ToolExecutionResult>,
  ): Promise<void> {
    const result = completion.result ?? {
      text: errorMessage(completion.error),
      isError: true,
    }
    await this.session.append({
      type: "tool/result",
      data: {
        role: "tool",
        toolCallId: completion.call.id,
        text: result.text,
        isError: result.isError,
        ...(result.images?.length ? { images: result.images } : {}),
      },
      surfaceOp: "append",
    })
  }

  /** 并发执行安全调用，独占调用形成屏障，结果始终按模型顺序提交。 */
  private async executeToolCalls(calls: readonly ToolCall[]): Promise<void> {
    if (this.phase.kind !== "running") {
      throw new Error("tool calls require a running phase")
    }

    const phase = this.phase
    const committer = createOrderedCommitter<ToolExecutionResult>(
      calls.length,
      (completion) => this.commitToolResult(completion),
    )
    await scheduleToolCalls(calls, {
      maxParallel: this.options.maxParallelTools ?? 4,
      executionMode: (call) => this.context.toolRegistry.executionMode(call),
      run: (call) => this.context.toolRegistry.execute(call, {
        signal: phase.abort.signal,
        cwd: this.session.cwd,
      }),
      onDispatch: (call) => this.recordToolCall(call),
      onCompletion: (completion) => committer.accept(completion),
      signal: phase.abort.signal,
    })

    if (committer.committedCount !== calls.length) {
      throw new Error("Not all tool results were committed")
    }
    phase.abort.signal.throwIfAborted()
  }

  /** 执行一个完整 turn，并返回是否还有下一 turn。 */
  private async turn(): Promise<boolean> {
    if (this.phase.kind !== "running") {
      throw new Error("agent turn requires a running phase")
    }

    const phase = this.phase
    const turn = phase.turn + 1
    phase.turn = turn
    phase.step = 0
    let reason: TurnEndReason = { kind: "completed" }
    let target: InboxTarget = "next-turn"
    let finished = false
    const maxSteps = this.options.maxSteps ?? 64

    await this.session.append({ type: "turn/start", data: { turn } })
    this.undoTracker.beginTurn(this.session.sessionId, turn)
    emitSafelyFrom(this.context, this, "agent/turn-start", { turn })

    try {
      for (let count = 0; count < maxSteps; count += 1) {
        phase.abort.signal.throwIfAborted()
        const messages = this.claim(target)
        const step = phase.step + 1
        const decision = await this.context.waterfall(
          this,
          "agent/pre-step",
          { messages, turn, step, signal: phase.abort.signal },
          async (): Promise<PreStepDecision> => ({
            kind: "enter",
            messages,
          }),
        )
        phase.abort.signal.throwIfAborted()

        if (decision.kind === "reject") {
          reason = { kind: "blocked", reason: decision.reason }
          finished = true
          break
        }

        if (count === 0 && decision.messages.length === 0) {
          finished = true
          break
        }

        for (const message of decision.messages) {
          await this.session.append({
            type: "user/message",
            data: message,
            surfaceOp: "append",
          })
        }
        if (count > 0 && decision.messages.length > 0) {
          emitSafelyFrom(this.context, this, "agent/steer-applied", {
            turn,
            step,
            texts: decision.messages.map((m) => m.text),
          })
        }

        phase.step = step
        await this.session.append({ type: "step/start", data: { turn, step } })
        let result: StepResult
        try {
          result = await this.step()
        } finally {
          await this.session.append({ type: "step/end", data: { turn, step } }).catch(() => undefined)
        }

        if (result?.kind === "max-tokens") {
          reason = result
          finished = true
          break
        }
        if (result?.kind === "completed" && this.pending("next-step") === 0) {
          reason = result
          finished = true
          break
        }
        target = "next-step"
      }

      if (!finished) {
        // 步数耗尽时不直接抛错丢弃进展：补 1 步（tool_choice="none" + 尾部临时 user 提示）强制基于已有信息汇总收尾。
        phase.abort.signal.throwIfAborted()
        const wrapUpStep = phase.step + 1
        phase.step = wrapUpStep
        await this.session.append({ type: "step/start", data: { turn, step: wrapUpStep } })
        let wrapResult: StepResult
        try {
          wrapResult = await this.step({ allowTools: false })
        } finally {
          await this.session.append({ type: "step/end", data: { turn, step: wrapUpStep } }).catch(() => undefined)
        }
        reason = wrapResult?.kind === "max-tokens"
          ? wrapResult
          : { kind: "completed", stepBudgetReached: true }
        finished = true
      }

      return this.pending("next-turn") > 0
    } catch (error) {
      if (phase.abort.signal.aborted) {
        // 中止本轮时丢弃尚未消费的本轮中途 steer，避免泄漏到下一轮新对话。
        this.inbox.discard("next-step")
        reason = {
          kind: "aborted",
          reason: String(phase.abort.signal.reason ?? "aborted"),
        }
      } else {
        reason = {
          kind: "error",
          error: errorMessage(error),
        }
        emitSafelyFrom(this.context, this, "agent/error", {
          turn,
          step: phase.step,
          error,
        })
      }
      throw error
    } finally {
      this.undoTracker.commitTurn(this.session.sessionId, turn)
      await this.session.append({ type: "turn/end", data: { turn, reason } }).catch(() => undefined)
      emitSafelyFrom(this.context, this, "agent/turn-end", { turn, reason })
    }
  }

  /** 占用唯一的 driver 槽位。 */
  private reserveDriver(): RunningPhase | undefined {
    if (this.phase.kind !== "idle") return

    const running: RunningPhase = {
      kind: "running",
      abort: new AbortController(),
      turn: this.session.lastTurn(),
      step: 0,
    }
    this.phase = running
    return running
  }

  /** 释放当前 driver，并把状态恢复为空闲。 */
  private releaseDriver(running: RunningPhase): void {
    if (this.phase !== running) return
    this.phase = { kind: "idle" }
  }

  /** 只在 Agent 空闲时启动 driver，并保存可等待的活动 Promise。 */
  private wakeDriver(): void {
    if (this.phase.kind !== "idle") return

    const running = this.reserveDriver()
    if (running === undefined) return

    const activity = Promise.withResolvers<void>()
    this.activityDone = activity.promise
    void this.kick(running).finally(activity.resolve)
  }

  /** 等待当前活动；活动结束时若有新活动，则继续等待。 */
  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      activity = this.activityDone
      await activity
    } while (activity !== this.activityDone)
  }

  /** 持续执行内部 turn，直到没有下一轮工作（idle）。 */
  private async kick(running: RunningPhase): Promise<void> {
    try {
      while (this.phase === running && await this.turn()) {}
    } catch {
      // turn 已经把错误写入 Session；driver 只负责收敛到 idle。
    } finally {
      this.releaseDriver(running)
      // 旧活动中止时，输入可能在它结束前进入 Inbox；释放后继续处理这些输入。
      if (this.pending() > 0) this.wakeDriver()
    }
  }
}

function mergeStreamingField(current: string, incoming: string | undefined): string {
  if (!incoming) return current
  if (current === incoming) return current
  return current + incoming
}

function hasUsageValues(usage: AssistantReply["usage"]): boolean {
  if (!usage) return false
  return (
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.totalTokens !== undefined
  )
}

function formatSummaryTranscript(messages: readonly Message[]): string {
  return messages.map((message) => {
    if (message.role === "user") {
      return `[user]\n${message.text}`
    }

    if (message.role === "assistant") {
      const calls = (message.toolCalls ?? []).map((call) =>
        `[tool call ${call.name} ${call.id}]\n${call.arguments}`,
      )
      return ["[assistant]", message.text, ...calls].filter(Boolean).join("\n")
    }

    return `[tool result ${message.toolCallId}]\n${message.isError ? "Error: " : ""}${message.text}`
  }).join("\n\n")
}

function truncateSummaryTranscript(transcript: string, maxChars: number): string {
  if (transcript.length <= maxChars) return transcript
  const headChars = Math.floor(maxChars * 0.4)
  const tailChars = maxChars - headChars
  return (
    transcript.slice(0, headChars) +
    `\n\n[... ${transcript.length - maxChars} characters omitted for compaction summary ...]\n\n` +
    transcript.slice(transcript.length - tailChars)
  )
}
