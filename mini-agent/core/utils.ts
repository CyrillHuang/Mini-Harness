import type { Message } from "../types.js"

/** 校验并返回正安全整数。 */
export function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`)
  }
  return value
}

/** 从任意异常或含 message 字段的对象中提取可读错误信息。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message
  }
  return String(error)
}

/** 从环境变量读取正整数，未设置或非法时返回默认值。 */
export function readPositiveIntEnv(
  raw: string | undefined,
  fallback: number,
): number {
  if (!raw || raw.trim().length === 0) return fallback
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/** 校验消息结构是否为合法的 user / assistant / tool Message。 */
export function isMessage(value: unknown): value is Message {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  if (candidate.role === "user") {
    return typeof candidate.text === "string"
  }
  if (candidate.role === "assistant") {
    return typeof candidate.text === "string"
  }
  return (
    candidate.role === "tool" &&
    typeof candidate.toolCallId === "string" &&
    typeof candidate.text === "string" &&
    typeof candidate.isError === "boolean"
  )
}

/** 校验 Session 血缘字段的一致性。 */
export function isSessionLineage(
  parentSession: unknown,
  delegationDepth: unknown,
): boolean {
  if (!Number.isSafeInteger(delegationDepth) || Number(delegationDepth) < 0) {
    return false
  }
  if (Number(delegationDepth) === 0) return parentSession === undefined
  return typeof parentSession === "string" && parentSession.trim().length > 0
}
