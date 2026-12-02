import type { ToolExecution } from "../types.js"

/** 工具执行前的策略决定。 */
export type ToolPreDecision =
  | { kind: "allow" }
  | { kind: "ask"; reason: string }
  | { kind: "deny"; reason: string }

/** 需要交给外部回答者处理的审批请求。 */
export type ApprovalRequest = {
  arguments?: string
  toolName: string
  callId: string
  reason: string
  /** 若由子 Agent 发起审批，标注来源子 Agent 名称。 */
  subagentName?: string
  /** 对 write / edit 工具预先生成的 Unified Diff 预览，供人工审查。 */
  previewDiff?: string
}

/** 审批流程的结果，执行层会据此决定是否放行。 */
export type ApprovalOutcome =
  | "allowed-once"
  | "rejected"
  | "cancelled"
  | "unavailable"

/** 确定性安全守卫：只能返回拒绝理由或弃权，不能主动放行。 */
export type ToolGuard = (
  execution: ToolExecution,
  args: Record<string, unknown>,
) => string | undefined | Promise<string | undefined>
