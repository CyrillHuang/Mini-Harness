import { Service, type Context } from "@deepseek-ai/cordis"
import type { ToolSchema } from "../types.js"

declare module "@deepseek-ai/cordis" {
  interface Context {
    prompt: PromptService
  }
}

type PromptSection = {
  name: string
  order: number
  text: string
}

type PromptGuideline = {
  order: number
  text: string
}

type PromptAssembly = {
  system: string
  tools: ToolSchema[]
}

type ToolProvider = () => readonly ToolSchema[]

export type PromptOptions = {
  persona?: string
}

const GUIDELINES_ORDER = 200

export class PromptService extends Service {
  private readonly sections = new Map<string, PromptSection>()
  private readonly guidelines: PromptGuideline[] = []
  private readonly providers: ToolProvider[] = []

  constructor(ctx: Context, options: PromptOptions = {}) {
    super(ctx, "prompt")

    ctx.effect(() => {
      return () => {
        this.sections.clear()
        this.guidelines.length = 0
        this.providers.length = 0
      }
    }, "prompt registrations")

    if (options.persona?.trim()) {
      ctx.effect(
        () => this.section("deployment:persona", 0, options.persona ?? ""),
        "deployment persona",
      )
    }
  }

  /** 注册一段有序 system prompt，返回按引用校验的移除函数。 */
  section(name: string, order: number, text: string): () => void {
    if (this.sections.has(name)) {
      throw new Error(`prompt section already registered: ${name}`)
    }

    const entry: PromptSection = { name, order, text }
    this.sections.set(name, entry)
    return () => {
      if (this.sections.get(name) === entry) {
        this.sections.delete(name)
      }
    }
  }

  /** 更新或清除一段动态 system prompt（文本为空时移除）。 */
  setSection(name: string, order: number, text: string | undefined): void {
    const trimmed = text?.trim()
    if (!trimmed) {
      this.sections.delete(name)
      return
    }
    this.sections.set(name, { name, order, text: trimmed })
  }

  /** 注册一条简洁行为准则（自动汇总去重至 Guidelines 区块）。 */
  guideline(text: string, order = 100): () => void {
    const trimmed = text.trim()
    if (!trimmed) return () => {}
    const entry: PromptGuideline = { order, text: trimmed }
    this.guidelines.push(entry)
    return () => {
      const idx = this.guidelines.indexOf(entry)
      if (idx >= 0) this.guidelines.splice(idx, 1)
    }
  }

  /** 注册动态工具 schema 来源，返回移除函数。 */
  tools(provider: ToolProvider): () => void {
    this.providers.push(provider)
    return () => {
      const index = this.providers.indexOf(provider)
      if (index >= 0) this.providers.splice(index, 1)
    }
  }

  /** 每次请求前按「静态在前、动态在后」顺序组装 system prompt 与工具列表，最大化缓存命中。 */
  assemble(): PromptAssembly {
    const allSections: PromptSection[] = [...this.sections.values()]

    if (this.guidelines.length > 0) {
      const seen = new Set<string>()
      const orderedRules = [...this.guidelines]
        .sort((left, right) => left.order - right.order)
        .filter((item) => {
          if (seen.has(item.text)) return false
          seen.add(item.text)
          return true
        })
        .map((item) => `- ${item.text}`)
      if (orderedRules.length > 0) {
        allSections.push({
          name: "core:guidelines",
          order: GUIDELINES_ORDER,
          text: `Guidelines:\n${orderedRules.join("\n")}`,
        })
      }
    }

    const system = allSections
      .sort((left, right) => left.order - right.order || compareNames(left.name, right.name))
      .map((section) => section.text.trim())
      .filter((text) => text.length > 0)
      .join("\n\n")

    const uniqueTools = new Map<string, ToolSchema>()
    for (const provider of this.providers) {
      for (const tool of provider()) {
        uniqueTools.set(tool.function.name, tool)
      }
    }

    const tools = [...uniqueTools.values()]
      .sort((left, right) => compareNames(left.function.name, right.function.name))
      .map((tool) => ({
        type: "function" as const,
        function: {
          name: tool.function.name,
          description: tool.function.description,
          parameters: structuredClone(tool.function.parameters),
        },
      }))

    return { system, tools }
  }
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
