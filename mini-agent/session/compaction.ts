import { isMessage } from "../core/utils.js"
import type { Message } from "../types.js"
import {
  deriveSurfaceEntries,
  validateToolCallPairs,
  type ToolPairValidation,
} from "./projection.js"
import type { LogEntry } from "./session.js"
import type { RequestEnvelope, TokenMeter } from "./token-meter.js"

export type CompactionTrigger = "pressure" | "context-overflow" | "manual"

export type CompactionPolicy = Readonly<{
  contextWindow: number
  thresholdRatio: number
  retainRatio: number
}>

export type CompactionPlan = Readonly<{
  trigger: CompactionTrigger
  pressure: number
  threshold: number
  shadowedRange: { start: number; end: number }
  shadowedSeqs: number[]
  retainedSeqs: number[]
}>

/** 根据当前 surface 规划要压缩的旧消息范围，不修改日志。 */
export function planCompaction(
  entries: readonly LogEntry[],
  trigger: CompactionTrigger,
  policy: CompactionPolicy,
  meter: TokenMeter,
  envelope?: RequestEnvelope,
): CompactionPlan | null {
  validatePolicy(policy)

  const surface = deriveSurfaceEntries(entries)
  if (surface.length === 0) return null

  const pairing = validateToolCallPairs(entries, surface)
  ensurePairingIsSafe(pairing)
  if (pairing.pendingCallSeqs.length > 0) return null

  const messages = surface.map((entry) => entry.data)
  const pressure = meter.measure(messages, envelope)
  const threshold = Math.floor(policy.contextWindow * policy.thresholdRatio)

  if (trigger === "manual") {
    // 若当前整个可见历史已经是单条压缩摘要且无新对话，无需重复压缩。
    if (surface.length === 1 && isCompactedSummaryMessage(surface[0]?.data)) {
      return null
    }
    return buildFullSurfacePlan(surface, trigger, pressure, threshold)
  }

  if (trigger === "pressure" && pressure < threshold) return null

  const includeActiveReasoning = messages.at(-1)?.role === "tool"
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i
      break
    }
  }

  const retainTokens = Math.floor(policy.contextWindow * policy.retainRatio)
  let retainedTokens = 0
  let cut = surface.length

  while (cut > 0) {
    const index = cut - 1
    const message = surface[index]?.data
    if (!message) break

    const cost = meter.estimate(message, {
      includeReasoning: includeActiveReasoning && index > lastUserIndex,
    })
    if (retainedTokens + cost > retainTokens) break

    retainedTokens += cost
    cut -= 1
  }

  // 如果最后一条消息（或其附带的本轮活跃思考）单条就超过 retain 预算，
  // 仍先保留末尾这一个单元，尝试把它之前的旧历史压掉。
  if (cut === surface.length && surface.length > 1) {
    cut = surface.length - 1
  }

  const indexBySeq = new Map(surface.map((entry, idx) => [entry.seq, idx]))

  // 迭代至不动点：如果切点位于任意工具调用和结果之间，扩展压缩范围直到结果之后。
  let expanded = true
  while (expanded) {
    expanded = false
    for (const pair of pairing.pairs) {
      const callIndex = indexBySeq.get(pair.callSeq)
      const resultIndex = indexBySeq.get(pair.resultSeq)
      if (
        callIndex !== undefined &&
        resultIndex !== undefined &&
        callIndex < cut &&
        resultIndex >= cut
      ) {
        cut = resultIndex + 1
        expanded = true
      }
    }
  }

  // 如果保留的最后一个单元是工具结果（例如最后一步含巨型思考超出 retain 预算，
  // 导致上面的不动点把 cut 推到了末尾），把切点退到该调用之前，
  // 既不拆开最后一对工具调用，又能把其前面所有旧历史压掉。
  if (cut >= surface.length) {
    const last = surface.at(-1)
    const pair = last === undefined
      ? undefined
      : pairing.pairs.find((candidate) => candidate.resultSeq === last.seq)
    if (pair) {
      const callIndex = indexBySeq.get(pair.callSeq)
      if (callIndex !== undefined && callIndex > 0) cut = callIndex
    }
  }

  const prefixAlreadySoleSummary =
    cut === 1 && isCompactedSummaryMessage(surface[0]?.data)
  const partialUnavailable =
    cut === 0 || cut >= surface.length || prefixAlreadySoleSummary

  if (trigger === "context-overflow") {
    // 若仅剩单条已压缩摘要，无内容可继续卸载，防止无限重压死循环。
    if (surface.length === 1 && isCompactedSummaryMessage(surface[0]?.data)) {
      return null
    }
    const retainedStillOverflows =
      !partialUnavailable &&
      meter.measure(messages.slice(cut), envelope) >= policy.contextWindow
    if (partialUnavailable || retainedStillOverflows) {
      return buildFullSurfacePlan(surface, trigger, pressure, threshold)
    }
  } else if (partialUnavailable) {
    return null
  }

  const shadowedSeqs = surface.slice(0, cut).map((entry) => entry.seq)
  const first = shadowedSeqs[0]
  const last = shadowedSeqs.at(-1)
  if (first === undefined || last === undefined) return null

  return {
    trigger,
    pressure,
    threshold,
    shadowedRange: { start: first, end: last },
    shadowedSeqs,
    retainedSeqs: surface.slice(cut).map((entry) => entry.seq),
  }
}

/** 返回计划范围对应的消息，供后续摘要器使用。 */
export function compactionMessages(
  entries: readonly LogEntry[],
  plan: CompactionPlan,
): Message[] {
  const bySeq = new Map(entries.map((entry) => [entry.seq, entry]))
  return plan.shadowedSeqs.flatMap((seq) => {
    const entry = bySeq.get(seq)
    return entry?.data && isMessage(entry.data) ? [entry.data] : []
  })
}

function ensurePairingIsSafe(pairing: ToolPairValidation): void {
  if (pairing.unpairedResultSeqs.length > 0) {
    throw new Error(
      `Unpaired tool result seqs: ${pairing.unpairedResultSeqs.join(", ")}`,
    )
  }
}

function isCompactedSummaryMessage(message: Message | undefined): boolean {
  return Boolean(
    message?.role === "user" &&
    message.text.startsWith("<compacted-summary>\n") &&
    message.text.endsWith("\n</compacted-summary>"),
  )
}

function buildFullSurfacePlan(
  surface: readonly { seq: number }[],
  trigger: CompactionTrigger,
  pressure: number,
  threshold: number,
): CompactionPlan | null {
  const shadowedSeqs = surface.map((entry) => entry.seq)
  const first = shadowedSeqs[0]
  const last = shadowedSeqs.at(-1)
  if (first === undefined || last === undefined) return null
  return {
    trigger,
    pressure,
    threshold,
    shadowedRange: { start: first, end: last },
    shadowedSeqs,
    retainedSeqs: [],
  }
}

function validatePolicy(policy: CompactionPolicy): void {
  if (!Number.isSafeInteger(policy.contextWindow) || policy.contextWindow <= 0) {
    throw new Error("contextWindow must be a positive integer")
  }
  if (!Number.isFinite(policy.thresholdRatio) || policy.thresholdRatio < 0 || policy.thresholdRatio > 1) {
    throw new Error("thresholdRatio must be between 0 and 1")
  }
  if (!Number.isFinite(policy.retainRatio) || policy.retainRatio < 0 || policy.retainRatio > 1) {
    throw new Error("retainRatio must be between 0 and 1")
  }
}
