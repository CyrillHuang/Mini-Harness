import { emitKeypressEvents } from "node:readline"
import { stdin as input, stdout as output } from "node:process"
import {
  REASONING_EFFORTS,
  type ProviderStatus,
  type ReasoningEffort,
  type SupportedProviderId,
} from "../llm/providers.js"
import { APPROVAL_MODES, type ApprovalMode } from "../tools/permission-rules.js"
import {
  SANDBOX_MODES,
  type SandboxConfig,
  type SandboxMode,
  type SandboxProbeResult,
} from "../tools/sandbox.js"
import {
  displayWidth,
  fitDisplayWidth,
  isMouseSequence,
  isPrintableText,
  moveCursorLeft,
  moveCursorRight,
  writeFrame,
} from "./terminal.js"
import type { TuiTheme } from "./theme.js"

export type ProviderPickResult =
  | { kind: "select"; providerId: SupportedProviderId }
  | { kind: "set-key"; providerId: SupportedProviderId; apiKey: string }
  | { kind: "clear-key"; providerId: SupportedProviderId }

/** 用键盘切换模型提供商、输入 API Key 或从在线拉取的模型列表中筛选切换模型。 */
export class ProviderPicker {
  constructor(
    private readonly write: (text: string) => void,
    private readonly theme: TuiTheme,
    private readonly rows: () => number = () => 24,
    private readonly columns: () => number = () => 80,
  ) {}

  async pickProvider(
    providers: readonly ProviderStatus[],
    signal: AbortSignal,
    initialKeyProvider?: SupportedProviderId,
  ): Promise<ProviderPickResult | undefined> {
    if (!input.isTTY || providers.length === 0) return undefined

    let selected = Math.max(
      0,
      providers.findIndex((p) =>
        initialKeyProvider ? p.id === initialKeyProvider : p.active,
      ),
    )
    let mode: "list" | "apikey" = initialKeyProvider ? "apikey" : "list"
    let keyBuffer = ""
    let keyCursor = 0
    let errorHint = ""

    emitKeypressEvents(input)
    input.setRawMode(true)
    input.resume()

    return await new Promise<ProviderPickResult | undefined>((resolve) => {
      let settled = false
      const finish = (value: ProviderPickResult | undefined) => {
        if (settled) return
        settled = true
        input.off("keypress", onKeypress)
        output.off("resize", render)
        signal.removeEventListener("abort", onAbort)
        input.setRawMode(false)
        this.write("\x1b[?25h")
        resolve(value)
      }
      const onAbort = () => finish(undefined)

      const onKeypress = (
        text: string | undefined,
        key: { name?: string; ctrl?: boolean; meta?: boolean; sequence?: string },
      ) => {
        if (isMouseSequence(text, key.sequence)) return
        const current = providers[selected]
        if (!current) return

        if (mode === "apikey") {
          if (key.name === "escape" || (key.ctrl && key.name === "c")) {
            if (initialKeyProvider) {
              finish(undefined)
              return
            }
            mode = "list"
            keyBuffer = ""
            keyCursor = 0
            errorHint = ""
            render()
            return
          }
          if (key.name === "return") {
            const trimmed = keyBuffer.trim()
            if (!trimmed) {
              finish({ kind: "clear-key", providerId: current.id })
              return
            }
            finish({ kind: "set-key", providerId: current.id, apiKey: trimmed })
            return
          }
          if (key.name === "left") keyCursor = moveCursorLeft(keyBuffer, keyCursor)
          else if (key.name === "right") keyCursor = moveCursorRight(keyBuffer, keyCursor)
          else if (key.name === "backspace") {
            if (keyCursor > 0) {
              const start = moveCursorLeft(keyBuffer, keyCursor)
              keyBuffer = keyBuffer.slice(0, start) + keyBuffer.slice(keyCursor)
              keyCursor = start
              errorHint = ""
            }
          } else if (key.name === "delete") {
            if (keyCursor < keyBuffer.length) {
              const end = moveCursorRight(keyBuffer, keyCursor)
              keyBuffer = keyBuffer.slice(0, keyCursor) + keyBuffer.slice(end)
              errorHint = ""
            }
          } else if (text && !key.ctrl && !key.meta && isPrintableText(text)) {
            keyBuffer = keyBuffer.slice(0, keyCursor) + text + keyBuffer.slice(keyCursor)
            keyCursor += text.length
            errorHint = ""
          }
          render()
          return
        }

        if (key.name === "escape" || (key.ctrl && key.name === "c")) {
          finish(undefined)
          return
        }
        if (key.name === "up") selected = (selected - 1 + providers.length) % providers.length
        else if (key.name === "down") selected = (selected + 1) % providers.length
        else if (text?.toLowerCase() === "k") {
          mode = "apikey"
          keyBuffer = ""
          keyCursor = 0
          errorHint = ""
        } else if (text?.toLowerCase() === "d" || key.name === "delete" || key.name === "backspace") {
          finish({ kind: "clear-key", providerId: current.id })
          return
        } else if (key.name === "return") {
          if (current.hasApiKey) {
            finish({ kind: "select", providerId: current.id })
            return
          }
          // 尚未配置 API Key 时直接引导用户输入。
          mode = "apikey"
          keyBuffer = ""
          keyCursor = 0
          errorHint = ""
        }
        render()
      }

      const render = () => {
        if (settled) return
        const current = providers[selected]
        if (mode === "apikey" && current) {
          const masked = "*".repeat(keyBuffer.length)
          const lines = [
            "",
            this.theme.assistant(`  Configure API key — ${current.label}`),
            this.theme.muted(`  Current key: ${current.maskedApiKey}   Endpoint: ${current.baseUrl}`),
            "",
            this.theme.muted("  Paste or type your API key (saved locally with 0600 permissions; leave empty to clear)"),
            "  > " + masked,
            "",
            ...(errorHint ? [this.theme.error("  " + errorHint), ""] : []),
            this.theme.muted("  Enter save / clear  Esc cancel"),
          ]
          const column = Math.min(this.columns(), 5 + keyCursor)
          writeFrame(this.write, lines, `\x1b[6;${column}H\x1b[?25h`)
          return
        }

        const lines = [
          "",
          this.theme.assistant("  Select LLM provider"),
          "",
          ...providers.map((provider, index) => {
            const isSelected = index === selected
            const marker = isSelected ? ">" : " "
            const tag = provider.active ? " [active]" : ""
            const modelText = provider.model || "(not selected)"
            const keyInfo = provider.hasApiKey ? `key: ${provider.maskedApiKey}` : "key: not set"
            const text = `  ${marker} ${(provider.id + tag).padEnd(18, " ")} model: ${modelText.padEnd(20, " ")} ${keyInfo}`
            if (!isSelected) return fitDisplayWidth(text, this.columns())
            return this.theme.selected(fitDisplayWidth(text, this.columns()))
          }),
          "",
          this.theme.muted("  Up/Down move  Enter select  K set/update key  D clear key  Esc back"),
        ]
        writeFrame(this.write, lines, "\x1b[?25l")
      }

      input.on("keypress", onKeypress)
      output.on("resize", render)
      signal.addEventListener("abort", onAbort, { once: true })
      render()
    })
  }

  /** 从在线拉取的 models 列表中交互式搜索与选择模型。 */
  async pickModel(
    provider: ProviderStatus,
    models: readonly string[],
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (!input.isTTY || models.length === 0) return undefined

    let filter = ""
    let filterCursor = 0
    let selected = Math.max(0, models.indexOf(provider.model))

    emitKeypressEvents(input)
    input.setRawMode(true)
    input.resume()

    return await new Promise<string | undefined>((resolve) => {
      let settled = false
      const finish = (value: string | undefined) => {
        if (settled) return
        settled = true
        input.off("keypress", onKeypress)
        output.off("resize", render)
        signal.removeEventListener("abort", onAbort)
        input.setRawMode(false)
        this.write("\x1b[?25h")
        resolve(value)
      }
      const onAbort = () => finish(undefined)

      const visibleModels = () => {
        const q = filter.trim().toLowerCase()
        if (!q) return models
        return models.filter((id) => id.toLowerCase().includes(q))
      }

      const onKeypress = (
        text: string | undefined,
        key: { name?: string; ctrl?: boolean; meta?: boolean; sequence?: string },
      ) => {
        if (isMouseSequence(text, key.sequence)) return
        if (key.name === "escape" || (key.ctrl && key.name === "c")) {
          finish(undefined)
          return
        }

        const list = visibleModels()
        if (key.name === "up") {
          if (list.length > 0) selected = (selected - 1 + list.length) % list.length
        } else if (key.name === "down") {
          if (list.length > 0) selected = (selected + 1) % list.length
        } else if (key.name === "left") {
          filterCursor = moveCursorLeft(filter, filterCursor)
        } else if (key.name === "right") {
          filterCursor = moveCursorRight(filter, filterCursor)
        } else if (key.name === "backspace") {
          if (filterCursor > 0) {
            const start = moveCursorLeft(filter, filterCursor)
            filter = filter.slice(0, start) + filter.slice(filterCursor)
            filterCursor = start
            selected = 0
          }
        } else if (key.name === "delete") {
          if (filterCursor < filter.length) {
            const end = moveCursorRight(filter, filterCursor)
            filter = filter.slice(0, filterCursor) + filter.slice(end)
            selected = 0
          }
        } else if (key.name === "return") {
          const picked = list[selected]
          if (picked) {
            finish(picked)
            return
          }
        } else if (text && !key.ctrl && !key.meta && isPrintableText(text)) {
          filter = filter.slice(0, filterCursor) + text + filter.slice(filterCursor)
          filterCursor += text.length
          selected = 0
        }
        render()
      }

      const render = () => {
        if (settled) return
        const list = visibleModels()
        selected = Math.max(0, Math.min(selected, Math.max(0, list.length - 1)))
        const height = Math.max(4, this.rows() - 9)
        const start = Math.max(0, Math.min(selected, list.length - height))
        const visible = list.slice(start, start + height)

        const lines = [
          "",
          this.theme.assistant(`  Select model — ${provider.label} (${list.length}/${models.length})`),
          this.theme.muted(`  Filter: `) + filter,
          "",
          ...(visible.length > 0
            ? visible.map((model, offset) => {
                const idx = start + offset
                const isSelected = idx === selected
                const marker = isSelected ? ">" : " "
                const suffix = model === provider.model ? " [active]" : ""
                const line = `  ${marker} ${model}${suffix}`
                if (!isSelected) return fitDisplayWidth(line, this.columns())
                return this.theme.selected(fitDisplayWidth(line, this.columns()))
              })
            : [this.theme.muted("  No models match current filter.")]),
          "",
          this.theme.muted("  Type to filter  Up/Down move  Enter select  Esc back"),
        ]
        const column = Math.min(
          this.columns(),
          11 + displayWidth(filter.slice(0, filterCursor)),
        )
        writeFrame(this.write, lines, `\x1b[3;${column}H\x1b[?25h`)
      }

      input.on("keypress", onKeypress)
      output.on("resize", render)
      signal.addEventListener("abort", onAbort, { once: true })
      render()
    })
  }

  async pickEffort(
    current: ReasoningEffort,
    signal: AbortSignal,
  ): Promise<ReasoningEffort | undefined> {
    if (!input.isTTY) return undefined

    const descriptions: Record<ReasoningEffort, string> = {
      off: "Disable thinking mode for fastest responses",
      low: "Light thinking for quick tasks and simple edits",
      medium: "Moderate thinking depth (default for subagents)",
      high: "Default balanced deep thinking (recommended)",
      max: "Maximum reasoning depth for hard problems",
    }
    let selected = Math.max(0, REASONING_EFFORTS.indexOf(current))

    emitKeypressEvents(input)
    input.setRawMode(true)
    input.resume()

    return await new Promise<ReasoningEffort | undefined>((resolve) => {
      let settled = false
      const finish = (value: ReasoningEffort | undefined) => {
        if (settled) return
        settled = true
        input.off("keypress", onKeypress)
        output.off("resize", render)
        signal.removeEventListener("abort", onAbort)
        input.setRawMode(false)
        this.write("\x1b[?25h")
        resolve(value)
      }
      const onAbort = () => finish(undefined)

      const onKeypress = (
        text: string | undefined,
        key: { name?: string; ctrl?: boolean; sequence?: string },
      ) => {
        if (isMouseSequence(text, key.sequence)) return
        if (key.name === "escape" || (key.ctrl && key.name === "c")) {
          finish(undefined)
          return
        }
        if (key.name === "up" || key.name === "k") {
          selected = (selected - 1 + REASONING_EFFORTS.length) % REASONING_EFFORTS.length
        } else if (key.name === "down" || key.name === "j") {
          selected = (selected + 1) % REASONING_EFFORTS.length
        } else if (key.name === "return") {
          finish(REASONING_EFFORTS[selected])
          return
        }
        render()
      }

      const render = () => {
        if (settled) return
        const lines = [
          "",
          this.theme.assistant("  Reasoning Effort"),
          this.theme.muted("  Controls thinking depth for DeepSeek (reasoning_effort) and Qwen (thinking_budget)."),
          "",
          ...REASONING_EFFORTS.map((level, idx) => {
            const isSelected = idx === selected
            const marker = isSelected ? ">" : " "
            const activeTag = level === current ? " [active]" : ""
            const label = `${level}${activeTag}`.padEnd(16, " ")
            const row = `  ${marker} ${label}${descriptions[level]}`
            const fitted = fitDisplayWidth(row, this.columns())
            return isSelected ? this.theme.selected(fitted) : fitted
          }),
          "",
          this.theme.muted("  Up/Down move  Enter select  Esc back"),
        ]
        writeFrame(this.write, lines, "\x1b[?25l")
      }

      input.on("keypress", onKeypress)
      output.on("resize", render)
      signal.addEventListener("abort", onAbort, { once: true })
      render()
    })
  }

  async pickApprovalMode(
    current: ApprovalMode,
    signal: AbortSignal,
  ): Promise<ApprovalMode | undefined> {
    if (!input.isTTY) return undefined

    const details: Record<ApprovalMode, { title: string; subtitle: string }> = {
      default: {
        title: "Default",
        subtitle: "Ask before sensitive operations (L0 rules + manual approval).",
      },
      auto: {
        title: "Auto",
        subtitle: "Automatically decide if commands run (L0 rules + L1 safety reviewer, fail-closed).",
      },
    }
    let selected = Math.max(0, APPROVAL_MODES.indexOf(current))

    emitKeypressEvents(input)
    input.setRawMode(true)
    input.resume()

    return await new Promise<ApprovalMode | undefined>((resolve) => {
      let settled = false
      const finish = (value: ApprovalMode | undefined) => {
        if (settled) return
        settled = true
        input.off("keypress", onKeypress)
        output.off("resize", render)
        signal.removeEventListener("abort", onAbort)
        input.setRawMode(false)
        this.write("\x1b[?25h")
        resolve(value)
      }
      const onAbort = () => finish(undefined)

      const onKeypress = (
        text: string | undefined,
        key: { name?: string; ctrl?: boolean; sequence?: string },
      ) => {
        if (isMouseSequence(text, key.sequence)) return
        if (key.name === "escape" || (key.ctrl && key.name === "c")) {
          finish(undefined)
          return
        }
        if (key.name === "up" || key.name === "k") {
          selected = (selected - 1 + APPROVAL_MODES.length) % APPROVAL_MODES.length
        } else if (key.name === "down" || key.name === "j") {
          selected = (selected + 1) % APPROVAL_MODES.length
        } else if (key.name === "return") {
          finish(APPROVAL_MODES[selected])
          return
        }
        render()
      }

      const render = () => {
        if (settled) return
        const lines = [
          "",
          this.theme.assistant("  Approval Mode"),
          this.theme.muted("  L0 rules in settings.json always run first (deny > ask > allow)."),
          "",
          ...APPROVAL_MODES.flatMap((mode, idx) => {
            const isSelected = idx === selected
            const marker = isSelected ? ">" : " "
            const activeTag = mode === current ? " [active]" : ""
            const info = details[mode]
            const titleLine = fitDisplayWidth(`  ${marker} ${info.title}${activeTag}`, this.columns())
            const subLine = this.theme.muted(fitDisplayWidth(`      ${info.subtitle}`, this.columns()).trimEnd())
            return [
              isSelected ? this.theme.selected(titleLine) : titleLine,
              subLine,
              "",
            ]
          }),
          this.theme.muted("  Up/Down move  Enter select  Esc back"),
        ]
        writeFrame(this.write, lines, "\x1b[?25l")
      }

      input.on("keypress", onKeypress)
      output.on("resize", render)
      signal.addEventListener("abort", onAbort, { once: true })
      render()
    })
  }

  async pickSandboxMode(
    current: SandboxConfig,
    probe: SandboxProbeResult,
    signal: AbortSignal,
  ): Promise<{ kind: "mode"; mode: SandboxMode } | { kind: "network"; allowNetwork: boolean } | undefined> {
    if (!input.isTTY) return undefined

    const details: Record<SandboxMode, { title: string; subtitle: string }> = {
      off: {
        title: "Off",
        subtitle: "Run bash directly on host (still protected by L0/L1/L2 approval).",
      },
      "workspace-write": {
        title: "Workspace Write",
        subtitle: "Read-only OS root, writable workspace + /tmp, masked credentials, PID/IPC isolated.",
      },
      "read-only": {
        title: "Read Only",
        subtitle: "Read-only OS root and workspace (only /tmp writable), masked credentials.",
      },
    }
    let selected = Math.max(0, SANDBOX_MODES.indexOf(current.mode))

    emitKeypressEvents(input)
    input.setRawMode(true)
    input.resume()

    return await new Promise((resolve) => {
      let settled = false
      const finish = (
        value: { kind: "mode"; mode: SandboxMode } | { kind: "network"; allowNetwork: boolean } | undefined,
      ) => {
        if (settled) return
        settled = true
        input.off("keypress", onKeypress)
        output.off("resize", render)
        signal.removeEventListener("abort", onAbort)
        input.setRawMode(false)
        this.write("\x1b[?25h")
        resolve(value)
      }
      const onAbort = () => finish(undefined)

      const onKeypress = (
        text: string | undefined,
        key: { name?: string; ctrl?: boolean; sequence?: string },
      ) => {
        if (isMouseSequence(text, key.sequence)) return
        if (key.name === "escape" || (key.ctrl && key.name === "c")) {
          finish(undefined)
          return
        }
        if (key.name === "up" || key.name === "k") {
          selected = (selected - 1 + SANDBOX_MODES.length) % SANDBOX_MODES.length
        } else if (key.name === "down" || key.name === "j") {
          selected = (selected + 1) % SANDBOX_MODES.length
        } else if (text?.toLowerCase() === "n") {
          finish({ kind: "network", allowNetwork: !current.allowNetwork })
          return
        } else if (key.name === "return") {
          const picked = SANDBOX_MODES[selected]
          if (picked) finish({ kind: "mode", mode: picked })
          return
        }
        render()
      }

      const render = () => {
        if (settled) return
        const backendStatus = probe.available
          ? this.theme.success(`Backend: ${probe.backend} (available)`)
          : this.theme.warning(`Backend: unavailable — ${probe.reason ?? "unsupported"}`)
        const netLabel = current.allowNetwork ? "ON (network allowed)" : "OFF (offline / isolated)"
        const lines = [
          "",
          this.theme.assistant("  OS Process Sandbox (bash)"),
          `  ${backendStatus}`,
          this.theme.muted(`  Network inside sandbox: ${netLabel}`),
          "",
          ...SANDBOX_MODES.flatMap((mode, idx) => {
            const isSelected = idx === selected
            const marker = isSelected ? ">" : " "
            const activeTag = mode === current.mode ? " [active]" : ""
            const info = details[mode]
            const titleLine = fitDisplayWidth(`  ${marker} ${info.title}${activeTag}`, this.columns())
            const subLine = this.theme.muted(fitDisplayWidth(`      ${info.subtitle}`, this.columns()).trimEnd())
            return [
              isSelected ? this.theme.selected(titleLine) : titleLine,
              subLine,
              "",
            ]
          }),
          this.theme.muted("  Up/Down move  Enter select  N toggle network  Esc back"),
        ]
        writeFrame(this.write, lines, "\x1b[?25l")
      }

      input.on("keypress", onKeypress)
      output.on("resize", render)
      signal.addEventListener("abort", onAbort, { once: true })
      render()
    })
  }
}
