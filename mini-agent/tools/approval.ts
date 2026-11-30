import { Service, type Context } from "@deepseek-ai/cordis"
import { emitSafelyFrom } from "../events.js"
import type {
  ApprovalOutcome,
  ApprovalRequest,
} from "./permission.js"

export type ApprovalPolicy = "ask" | "never"

declare module "@deepseek-ai/cordis" {
  interface Context {
    approval: ApprovalService
  }

  interface Events {
    "approval/request": (
      request: ApprovalRequest,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    "approval/asked": (request: ApprovalRequest) => void
    "approval/cancelled": (request: ApprovalRequest) => void
    "approval/decided": (
      request: ApprovalRequest,
      outcome: ApprovalOutcome,
    ) => void
  }
}

const APPROVAL_OUTCOMES: readonly ApprovalOutcome[] = [
  "allowed-once",
  "rejected",
  "cancelled",
  "unavailable",
]

/** 管理一次审批请求，不执行工具本身。 */
export class ApprovalService extends Service {
  private policy: ApprovalPolicy = "ask"

  constructor(ctx: Context) {
    super(ctx, "approval")
  }

  setPolicy(policy: ApprovalPolicy): void {
    this.policy = policy
  }

  getPolicy(): ApprovalPolicy {
    return this.policy
  }

  /**
   * 仅向外部审批通道询问决定（不触发本作用域的 approval/decided 持久化）。
   * 供子 Agent 代理转发给父级 UI 使用，避免重复持久化污染父会话。
   */
  async ask(
    request: ApprovalRequest,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome> {
    signal?.throwIfAborted()

    if (this.policy === "never") {
      return "rejected"
    }

    emitSafelyFrom(this.ctx, this, "approval/asked", request)

    let raw: unknown
    try {
      raw = await raceWithAbort(
        this.ctx.waterfall(
          this,
          "approval/request",
          request,
          async () => "unavailable",
        ),
        signal,
        () => emitSafelyFrom(this.ctx, this, "approval/cancelled", request),
      )
    } catch (error) {
      if (signal?.aborted) throw error
      raw = "unavailable"
    }

    signal?.throwIfAborted()
    return normalizeApprovalOutcome(raw)
  }

  /** 通过 approval/request waterfall 获取并规范化审批结果，并广播决定事件。 */
  async request(
    request: ApprovalRequest,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const outcome = await this.ask(request, signal)
    signal?.throwIfAborted()
    emitSafelyFrom(this.ctx, this, "approval/decided", request, outcome)
    return outcome
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    onAbort?.()
    return Promise.reject(signal.reason)
  }

  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.()
      reject(signal.reason)
    }
    signal.addEventListener("abort", handleAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", handleAbort)
        reject(error)
      },
    )
  })
}

function normalizeApprovalOutcome(value: unknown): ApprovalOutcome {
  return typeof value === "string" && APPROVAL_OUTCOMES.includes(value as ApprovalOutcome)
    ? value as ApprovalOutcome
    : "unavailable"
}

export const approvalPlugin = {
  name: "approval",

  apply(ctx: Context) {
    new ApprovalService(ctx)
  },
}
