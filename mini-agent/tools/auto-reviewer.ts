import { errorMessage } from "../core/utils.js"
import type { Message, ToolExecution } from "../types.js"
import type { ToolPreDecision } from "./permission.js"

export type AutoReviewInput = Readonly<{
  execution: ToolExecution
  userIntent?: string
}>

export type AutoToolReviewer = (
  input: AutoReviewInput,
) => Promise<ToolPreDecision>

export type FastReviewModel = (
  messages: Message[],
  system: string,
  signal?: AbortSignal,
  timeoutMs?: number,
) => Promise<string>

const AUTO_REVIEW_SYSTEM_PROMPT = [
  "You are a strict security reviewer for a terminal coding agent running on the user's machine (treat every command cautiously even when an OS sandbox is enabled).",
  "Decide whether the proposed tool call is safe to run automatically without asking the user.",
  "",
  "Respond with ONLY a valid JSON object (no markdown fences, no extra text):",
  "{\"decision\":\"allow\"|\"ask\",\"reason\":\"one concise sentence\"}",
  "",
  "Guidelines:",
  "- Choose \"allow\" ONLY when the action clearly aligns with the user's request, stays within the workspace, is read-only or easily reversible, and has no risky external side effects (e.g., inspecting/reading, editing project source files requested by the user, running local builds/tests/typechecks/linters).",
  "- Choose \"ask\" for destructive operations (rm, git reset --hard, git clean, deleting/overwriting unrelated data), privilege escalation (sudo, su, chmod, chown), external/network side effects (git push, publish, curl/wget uploading or piping to shell, ssh), modifying sensitive/credential/config files (.env, .git internals, SSH keys, auth/secrets, CI deploy configs), writing outside the workspace, chained/obfuscated shell commands, or anything ambiguous or unrelated to the user's request.",
  "- When uncertain, always choose \"ask\".",
].join("\n")

/** 解析 L1 分类器返回的 JSON；任何异常或非明确 allow 均 Fail-Closed 降级为 ask。 */
export function parseAutoReviewVerdict(raw: string): ToolPreDecision {
  const cleaned = stripCodeFences(raw.trim())
  const start = cleaned.indexOf("{")
  const end = cleaned.lastIndexOf("}")
  if (start < 0 || end < start) {
    return {
      kind: "ask",
      reason: "[Auto] Safety reviewer returned non-JSON output; manual approval required.",
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return {
      kind: "ask",
      reason: "[Auto] Safety reviewer returned invalid JSON; manual approval required.",
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      kind: "ask",
      reason: "[Auto] Safety reviewer returned unexpected payload; manual approval required.",
    }
  }

  const obj = parsed as Record<string, unknown>
  const decision = obj.decision
  const reason = typeof obj.reason === "string" && obj.reason.trim()
    ? obj.reason.trim()
    : "Potential risk requires manual confirmation."

  if (decision === "allow") {
    return { kind: "allow" }
  }
  if (decision === "ask") {
    return { kind: "ask", reason: `[Auto] ${reason}` }
  }
  return {
    kind: "ask",
    reason: `[Auto] Unrecognized reviewer decision; manual approval required.`,
  }
}

/** 构造 L1 安全评审器：复用当前模型（关闭思考），任何超时/网络/格式故障一律 Fail-Closed 退回 L2 人工弹窗。 */
export function createLlmAutoReviewer(
  callFastModel: FastReviewModel,
  timeoutMs = 12_000,
): AutoToolReviewer {
  return async ({ execution, userIntent }): Promise<ToolPreDecision> => {
    const argsSnippet = execution.arguments.length > 1500
      ? execution.arguments.slice(0, 1500) + "...(truncated)"
      : execution.arguments
    const intentSnippet = userIntent?.trim()
      ? userIntent.trim().slice(0, 500)
      : "(not provided)"

    const userPrompt = [
      `Workspace: ${execution.cwd ?? "(unknown)"}`,
      `Latest user request: ${intentSnippet}`,
      `Tool: ${execution.name}`,
      `Arguments: ${argsSnippet}`,
    ].join("\n")

    try {
      const raw = await callFastModel(
        [{ role: "user", text: userPrompt }],
        AUTO_REVIEW_SYSTEM_PROMPT,
        undefined,
        timeoutMs,
      )
      return parseAutoReviewVerdict(raw)
    } catch (error) {
      return {
        kind: "ask",
        reason: `[Auto] Safety review failed (${errorMessage(error)}); manual approval required.`,
      }
    }
  }
}

function stripCodeFences(text: string): string {
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
  return match ? match[1]! : text
}
