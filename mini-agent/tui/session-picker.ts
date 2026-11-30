import { emitKeypressEvents } from "node:readline"
import { stdin as input, stdout as output } from "node:process"
import type { SessionSummary } from "../session/catalog.js"
import {
  displayWidth,
  fitDisplayWidth,
  isMouseSequence,
  isPrintableText,
  moveCursorLeft,
  moveCursorRight,
} from "./terminal.js"
import type { TuiTheme } from "./theme.js"

export type SessionChoice =
  | { kind: "new"; name?: string }
  | { kind: "open"; id: string }
  | { kind: "rename"; id: string; name: string }

/** 用键盘选择已有 Session 或创建新的 Session。 */
export class SessionPicker {
  constructor(
    private readonly write: (text: string) => void,
    private readonly theme: TuiTheme,
    private readonly rows: () => number = () => 24,
    private readonly columns: () => number = () => 80,
  ) {}

  async pick(
    workspacePath: string,
    summaries: readonly SessionSummary[],
    signal: AbortSignal,
  ): Promise<SessionChoice | undefined> {
    if (!input.isTTY) return { kind: "new" }

    const items: Array<SessionChoice & { label: string; name?: string }> = [
      { kind: "new", label: "New session" },
      ...summaries.map((summary) => ({
        kind: "open" as const,
        id: summary.id,
        name: summary.name,
        label: `${summary.name}  [${summary.id.slice(-8)}]`,
      })),
    ]
    let selected = 0
    let mode: "list" | "name" = "list"
    let nameMode: "new" | "rename" = "new"
    let renameId: string | undefined
    let nameBuffer = ""
    let nameCursor = 0

    emitKeypressEvents(input)
    input.setRawMode(true)
    input.resume()

    return await new Promise<SessionChoice | undefined>((resolve) => {
      let settled = false
      const finish = (value: SessionChoice | undefined) => {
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
        if (mode === "name") {
          if (key.name === "escape" || (key.ctrl && key.name === "c")) {
            mode = "list"
            render()
            return
          }
          if (key.name === "return") {
            const name = nameBuffer.trim() || "Untitled session"
            if (nameMode === "rename" && renameId) {
              finish({ kind: "rename", id: renameId, name })
            } else {
              finish({ kind: "new", name })
            }
            return
          }
          if (key.name === "left") nameCursor = moveCursorLeft(nameBuffer, nameCursor)
          else if (key.name === "right") nameCursor = moveCursorRight(nameBuffer, nameCursor)
          else if (key.name === "backspace") {
            if (nameCursor > 0) {
              const start = moveCursorLeft(nameBuffer, nameCursor)
              nameBuffer = nameBuffer.slice(0, start) + nameBuffer.slice(nameCursor)
              nameCursor = start
            }
          } else if (key.name === "delete") {
            if (nameCursor < nameBuffer.length) {
              const end = moveCursorRight(nameBuffer, nameCursor)
              nameBuffer = nameBuffer.slice(0, nameCursor) + nameBuffer.slice(end)
            }
          } else if (text && !key.ctrl && !key.meta && isPrintableText(text)) {
            nameBuffer = nameBuffer.slice(0, nameCursor) + text + nameBuffer.slice(nameCursor)
            nameCursor += text.length
          }
          render()
          return
        }

        if (key.name === "escape" || (key.ctrl && key.name === "c")) {
          finish(undefined)
          return
        }
        if (key.name === "up") selected = Math.max(0, selected - 1)
        else if (key.name === "down") selected = Math.min(items.length - 1, selected + 1)
        else if (key.name === "r") {
          const item = items[selected]
          if (item?.kind === "open") {
            mode = "name"
            nameMode = "rename"
            renameId = item.id
            nameBuffer = item.name ?? ""
            nameCursor = nameBuffer.length
          }
        } else if (key.name === "return") {
          const item = items[selected]
          if (item) {
            if (item.kind === "new") {
              mode = "name"
              nameMode = "new"
              renameId = undefined
              nameBuffer = ""
              nameCursor = 0
            } else {
              finish({ kind: "open", id: item.id })
              return
            }
          }
        }
        render()
      }
      const render = () => {
        if (settled) return
        if (mode === "name") {
          const lines = [
            "",
            this.theme.assistant(nameMode === "rename" ? "  Rename session" : "  New session"),
            this.theme.muted("  Workspace: " + workspacePath),
            "",
            this.theme.muted("  Session name"),
            "  > " + nameBuffer,
            "",
            this.theme.muted(
              nameMode === "rename"
                ? "  Type a name  Enter save  Esc back"
                : "  Type a name  Enter create  Esc back",
            ),
          ]
          const column = Math.min(
            this.columns(),
            5 + displayWidth(nameBuffer.slice(0, nameCursor)),
          )
          this.write(
            "\x1b[2J\x1b[H" + lines.join("\n")
            + `\x1b[?25h\x1b[6;${column}H`,
          )
          return
        }

        const height = Math.max(4, this.rows() - 8)
        const start = Math.max(0, Math.min(selected, items.length - height))
        const visible = items.slice(start, start + height)
        const lines = [
          "",
          this.theme.assistant("  Select session"),
          this.theme.muted("  Workspace: " + workspacePath),
          "",
          ...visible.map((item, index) => {
            const marker = start + index === selected ? ">" : " "
            const line = `  ${marker} ${item.label}`
            if (start + index !== selected) return line
            return this.theme.selected(fitDisplayWidth(line, this.columns()))
          }),
          "",
          this.theme.muted("  Up/Down move  Enter select  R rename  Esc back"),
        ]
        this.write("\x1b[2J\x1b[H" + lines.join("\n") + "\x1b[?25l")
      }
      input.on("keypress", onKeypress)
      output.on("resize", render)
      signal.addEventListener("abort", onAbort, { once: true })
      render()
    })
  }
}
