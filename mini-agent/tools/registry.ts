import { Service, type Context } from "@deepseek-ai/cordis"
import { errorMessage } from "../core/utils.js"
import { emitSafelyFrom } from "../events.js"
import type {
  ToolCall,
  Tool,
  ToolExecution,
  ToolExecutionResult,
  ToolSchema,
} from "../types.js"
import type { ToolGuard, ToolPreDecision } from "./permission.js"
import type { ToolExecutionMode } from "./scheduler.js"

export type { ToolGuard, ToolPreDecision } from "./permission.js"

export type ToolExecutionOptions = {
  signal?: AbortSignal
  cwd?: string
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    toolRegistry: ToolRegistry
  }

  interface Events {
    "tool/call": (exec: ToolExecution) => void
    "tools/pre-execute": (
      exec: ToolExecution,
      next: () => Promise<ToolPreDecision>,
    ) => Promise<ToolPreDecision>
    "tools/execute": (
      exec: ToolExecution,
      next: () => Promise<ToolExecutionResult>,
    ) => Promise<ToolExecutionResult>
    "tools/post-execute": (
      exec: ToolExecution,
      result: ToolExecutionResult,
      next: () => Promise<ToolExecutionResult>,
    ) => Promise<ToolExecutionResult>
    "tools/result": (
      exec: ToolExecution,
      result: Readonly<ToolExecutionResult>,
    ) => void
  }
}

export class ToolRegistry extends Service {
  private readonly tools = new Map<string, Tool>()
  private readonly guards: ToolGuard[] = []

  constructor(ctx: Context) {
    super(ctx, "toolRegistry")

    ctx.effect(
      () => ctx.prompt.tools(() => this.schemas()),
      "tool schema provider",
    )
  }

  register(tool: Tool): () => void {
    const name = tool.schema.function.name
    if (this.tools.has(name)) {
      throw new Error(`tool already registered: ${name}`)
    }

    this.tools.set(name, tool)
    return () => {
      if (this.tools.get(name) === tool) this.tools.delete(name)
    }
  }

  list(): Tool[] {
    return [...this.tools.values()]
  }

  schemas(): ToolSchema[] {
    return this.list().map((tool) => tool.schema)
  }

  /** 只有工具对当前参数明确声明安全时才允许并发。 */
  executionMode(call: ToolCall): ToolExecutionMode {
    const classifier = this.tools.get(call.name)?.isConcurrencySafe
    if (!classifier) return "exclusive"

    try {
      const args = parseArguments(call.arguments)
      return classifier(args) === true ? "parallel" : "exclusive"
    } catch {
      return "exclusive"
    }
  }

  registerGuard(guard: ToolGuard): () => void {
    this.guards.push(guard)
    return () => {
      const index = this.guards.indexOf(guard)
      if (index >= 0) this.guards.splice(index, 1)
    }
  }

  private async guardReason(
    execution: ToolExecution,
    args: Record<string, unknown>,
  ): Promise<string | undefined> {
    for (const guard of this.guards) {
      const reason = await guard(execution, args)
      if (reason !== undefined) return reason
    }

    return undefined
  }

  /**
   * 统一工具执行流水线（严格顺序）：
   * 1. 工具存在性 + JSON 参数解析与 Schema 校验
   * 2. 确定性安全守卫（workspace-guard，拒绝前不弹窗）
   * 3. 策略决策（tools/pre-execute）与人工审批
   * 4. 工具执行（tools/execute）与后置处理（tools/post-execute）
   */
  async execute(
    call: ToolCall,
    options: ToolExecutionOptions = {},
  ): Promise<ToolExecutionResult> {
    const exec: ToolExecution = Object.freeze({
      id: call.id,
      name: call.name,
      arguments: call.arguments,
      cwd: options.cwd,
    })

    options.signal?.throwIfAborted()

    let result: ToolExecutionResult
    try {
      const tool = this.tools.get(exec.name)
      if (!tool) {
        result = { text: `Unknown tool: ${exec.name}`, isError: true }
      } else {
        const parsed = parseArguments(exec.arguments)
        const schemaError = validateAgainstSchema(
          tool.schema.function.parameters,
          parsed,
        )
        if (schemaError) {
          result = { text: `Invalid tool arguments: ${schemaError}`, isError: true }
        } else {
          const deniedByGuard = await this.guardReason(exec, parsed)
          if (deniedByGuard) {
            result = { text: `Tool call denied: ${deniedByGuard}`, isError: true }
          } else {
            const decision = await this.ctx.waterfall(
              this,
              "tools/pre-execute",
              exec,
              async (): Promise<ToolPreDecision> => ({ kind: "allow" }),
            )

            if (decision.kind === "deny") {
              result = {
                text: `Tool call denied: ${decision.reason}`,
                isError: true,
              }
            } else {
              const outcome = decision.kind === "ask"
                ? await this.ctx.approval.request({
                    toolName: exec.name,
                    arguments: exec.arguments,
                    callId: exec.id,
                    reason: decision.reason,
                  }, options.signal)
                : "allowed-once"
              if (outcome !== "allowed-once") {
                result = {
                  text: `Tool call denied: approval ${outcome}`,
                  isError: true,
                }
              } else {
                result = await this.ctx.waterfall(
                  this,
                  "tools/execute",
                  exec,
                  () => this.executeBody(tool, parsed, options, exec.id),
                )
              }
            }
          }
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      result = { text: errorMessage(error), isError: true }
    }

    try {
      result = await this.ctx.waterfall(
        this,
        "tools/post-execute",
        exec,
        result,
        async () => result,
      )
    } catch (error) {
      if (options.signal?.aborted) throw error
      result = { text: errorMessage(error), isError: true }
    }

    options.signal?.throwIfAborted()
    const finalResult = Object.freeze(normalizeResult(result))
    emitSafelyFrom(this.ctx, this, "tools/result", exec, finalResult)
    return finalResult
  }

  /** 执行工具本体，并把正常返回值规范化成统一结果（支持纯文本或带图片附件的结构化结果）。 */
  private async executeBody(
    tool: Tool,
    args: Record<string, unknown>,
    options: ToolExecutionOptions,
    callId: string,
  ): Promise<ToolExecutionResult> {
    options.signal?.throwIfAborted()
    const value = await tool.execute(args, options.signal, options.cwd, callId)
    options.signal?.throwIfAborted()
    if (isStructuredToolResult(value)) {
      return normalizeResult(value)
    }
    return { text: String(value), isError: false }
  }
}

function parseArguments(raw: string): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Invalid tool arguments JSON: ${errorMessage(error)}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Tool arguments must be a JSON object")
  }
  return parsed as Record<string, unknown>
}

function validateAgainstSchema(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): string | undefined {
  if (schema.type !== "object") return undefined

  const required = Array.isArray(schema.required) ? schema.required : []
  for (const key of required) {
    if (typeof key === "string" && args[key] === undefined) {
      return `missing required field "${key}"`
    }
  }

  const properties =
    schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {}

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(properties, key)) {
        return `unexpected field "${key}"`
      }
    }
  }

  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue
    const prop = properties[key]
    if (!prop || typeof prop.type !== "string") continue
    if (!matchesJsonType(value, prop.type)) {
      return `field "${key}" must be of type ${prop.type}`
    }
  }

  return undefined
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value)
    case "boolean":
      return typeof value === "boolean"
    case "array":
      return Array.isArray(value)
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value)
    default:
      return true
  }
}

function isStructuredToolResult(value: unknown): value is ToolExecutionResult {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Partial<ToolExecutionResult>).text === "string" &&
    typeof (value as Partial<ToolExecutionResult>).isError === "boolean"
  )
}

function normalizeResult(result: ToolExecutionResult): ToolExecutionResult {
  const images = Array.isArray(result.images) && result.images.length > 0
    ? Object.freeze(
        result.images
          .filter(
            (img) =>
              img &&
              typeof img === "object" &&
              typeof img.mimeType === "string" &&
              typeof img.data === "string" &&
              img.data.length > 0,
          )
          .map((img) => Object.freeze({ mimeType: img.mimeType, data: img.data })),
      )
    : undefined
  return {
    text: String(result.text ?? ""),
    isError: Boolean(result.isError),
    ...(images && images.length > 0 ? { images } : {}),
  }
}

export const toolRegistryPlugin = {
  name: "tool-registry",
  inject: ["prompt", "approval"],

  apply(ctx: Context) {
    new ToolRegistry(ctx)
  },
}
