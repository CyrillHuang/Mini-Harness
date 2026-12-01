import type { Context } from "@deepseek-ai/cordis"
import type { Message } from "../types.js"
import { createLlmAutoReviewer, type AutoToolReviewer } from "./auto-reviewer.js"
import type { ToolPreDecision } from "./permission.js"
import {
  evaluatePermissionRules,
  loadApprovalMode,
  loadPermissionRules,
  type ApprovalMode,
  type PermissionRules,
} from "./permission-rules.js"

const SENSITIVE_TOOLS: Readonly<Record<string, string>> = {
  write: "This tool changes a file and needs your approval.",
  edit: "This tool changes a file and needs your approval.",
  bash: "This tool runs a shell command and needs your approval.",
}

export type ToolPolicyOptions = {
  /** 测试或嵌入场景可直接注入固定规则；省略时实时读取 <stateDir>/settings.json。 */
  rules?: PermissionRules
  /** 测试或嵌入场景可直接注入固定模式；省略时实时读取 <stateDir>/settings.json。 */
  mode?: ApprovalMode
  /** 测试或自定义场景可替换 L1 自动评审器；省略时复用当前 provider + model（强制关闭思考）。 */
  reviewer?: AutoToolReviewer
  env?: NodeJS.ProcessEnv
}

/**
 * 分层权限策略插件（零隐藏硬编码白名单）：
 * 1. L0：按 deny > ask > allow 评估用户可配置的 settings.json 规则；
 * 2. 模式分流（L0 未命中且属于敏感工具 write / edit / bash）：
 *    - default 模式 → 直接进 L2 人工弹窗；
 *    - auto 模式    → 统一进 L1 轻量 LLM 安全评审，Fail-Closed 退回 L2 人工弹窗。
 */
export const toolPolicyPlugin = {
  name: "tool-policy",

  apply(ctx: Context, options: ToolPolicyOptions = {}) {
    ctx.effect(() => {
      return ctx.on("tools/pre-execute", async (execution, next): Promise<ToolPreDecision> => {
        const rules = options.rules ?? loadPermissionRules(options.env)
        const matched = evaluatePermissionRules(rules, execution)
        if (matched) {
          if (matched.decision === "deny") {
            return {
              kind: "deny",
              reason: `Blocked by permission rule "${matched.rule}".`,
            }
          }
          if (matched.decision === "ask") {
            return {
              kind: "ask",
              reason: `Requires approval per rule "${matched.rule}".`,
            }
          }
          return { kind: "allow" }
        }

        const defaultReason = SENSITIVE_TOOLS[execution.name]
        if (!defaultReason) {
          return next()
        }

        const mode = options.mode ?? loadApprovalMode(options.env)
        if (mode === "auto") {
          const reviewer = options.reviewer ?? resolveDefaultReviewer(ctx)
          if (!reviewer) {
            return {
              kind: "ask",
              reason: "[Auto] Safety reviewer unavailable; manual approval required.",
            }
          }
          return reviewer({
            execution,
            userIntent: resolveLatestUserIntent(ctx),
          })
        }

        return { kind: "ask", reason: defaultReason }
      })
    }, "tool policy handlers")
  },
}

function resolveDefaultReviewer(ctx: Context): AutoToolReviewer | undefined {
  try {
    const providers = ctx.get("providers") as {
      reviewWithFastModel?: (
        messages: Message[],
        system: string,
        signal?: AbortSignal,
        timeoutMs?: number,
      ) => Promise<string>
    } | undefined
    if (providers?.reviewWithFastModel) {
      return createLlmAutoReviewer(providers.reviewWithFastModel.bind(providers))
    }
  } catch {
    // ignore missing providers service in isolated tests
  }
  return undefined
}

function resolveLatestUserIntent(ctx: Context): string | undefined {
  try {
    const sessions = ctx.get("sessions") as {
      currentOrUndefined?: () => { messages: () => Message[] } | undefined
    } | undefined
    const messages = sessions?.currentOrUndefined?.()?.messages()
    if (!messages?.length) return undefined
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]
      if (msg?.role === "user" && msg.text.trim()) {
        return msg.text
      }
    }
  } catch {
    // ignore missing sessions service
  }
  return undefined
}
