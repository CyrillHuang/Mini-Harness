import { emitKeypressEvents } from "node:readline"
import { stdin as input, stdout as output } from "node:process"
import type { Workspace } from "../core/workspace.js"
import type { SessionSummary } from "../session/catalog.js"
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

export type ResumeData = Readonly<{
  currentSessionId: string
  workspaces: readonly Workspace[]
  activeSessions: readonly SessionSummary[]
  archivedSessions: readonly SessionSummary[]
}>

export type ResumeCallbacks = Readonly<{
  load: () => Promise<ResumeData>
  rename: (sessionId: string, name: string) => Promise<void>
  setArchived: (sessionId: string, archived: boolean) => Promise<void>
  deleteArchived: (sessionId: string) => Promise<void>
  removeWorkspace: (cwd: string) => Promise<boolean>
}>

export type ResumeChoice =
  | { kind: "open"; id: string }
  | { kind: "new"; cwd: string; name?: string }

export type ResumeRow =
  | { kind: "workspace"; cwd: string; title: string }
  | { kind: "session"; summary: SessionSummary; isCurrent: boolean }

/** 将跨工作区的会话按工作区归组并支持关键词过滤。 */
export function buildResumeRows(
  data: ResumeData,
  tab: "active" | "archived",
  filter: string,
): ResumeRow[] {
  const sessions = tab === "active" ? data.activeSessions : data.archivedSessions
  const titleByPath = new Map(data.workspaces.map((w) => [w.path, w.title]))
  const q = filter.trim().toLowerCase()

  const grouped = new Map<string, SessionSummary[]>()
  if (tab === "active") {
    for (const ws of data.workspaces) {
      grouped.set(ws.path, [])
    }
  }
  for (const s of sessions) {
    const title = titleByPath.get(s.cwd) ?? s.cwd.split(/[/\\]/).at(-1) ?? s.cwd
    if (
      q &&
      !s.name.toLowerCase().includes(q) &&
      !s.id.toLowerCase().includes(q) &&
      !s.cwd.toLowerCase().includes(q) &&
      !title.toLowerCase().includes(q)
    ) {
      continue
    }
    const list = grouped.get(s.cwd) ?? []
    list.push(s)
    grouped.set(s.cwd, list)
  }

  const rows: ResumeRow[] = []
  for (const [cwd, list] of grouped) {
    const title = titleByPath.get(cwd) ?? cwd.split(/[/\\]/).at(-1) ?? cwd
    // 过滤开启或归档视图下，隐藏空工作区；活跃视图无过滤时展示所有已知工作区方便直接新建会话。
    if (list.length === 0 && (q || tab === "archived")) continue
    rows.push({ kind: "workspace", cwd, title })
    for (const summary of list) {
      rows.push({
        kind: "session",
        summary,
        isCurrent: summary.id === data.currentSessionId,
      })
    }
  }
  return rows
}

/** 本机全局 Workspace & Session 交互式管理器（/resume）。 */
export class ResumePicker {
  constructor(
    private readonly write: (text: string) => void,
    private readonly theme: TuiTheme,
    private readonly rows: () => number = () => 24,
    private readonly columns: () => number = () => 80,
  ) {}

  async pick(
    callbacks: ResumeCallbacks,
    signal: AbortSignal,
  ): Promise<ResumeChoice | undefined> {
    if (!input.isTTY) return undefined

    let data = await callbacks.load()
    let tab: "active" | "archived" = "active"
    let filter = ""
    let filterCursor = 0
    let selected = 0
    let mode: "list" | "rename" | "new" | "confirm-delete" | "confirm-remove-workspace" = "list"
    let editBuffer = ""
    let editCursor = 0
    let targetId: string | undefined
    let targetCwd: string | undefined
    let targetLabel = ""
    let statusMessage = ""
    let busy = false

    const computeSelectable = () => {
      const allRows = buildResumeRows(data, tab, filter)
      const selectableIndices: number[] = []
      for (let i = 0; i < allRows.length; i += 1) {
        const row = allRows[i]
        if (!row) continue
        // 在活跃页里，工作区标题行和会话行都可以选中（选中工作区行按 N/Enter 可新建会话）
        if (row.kind === "session" || tab === "active") {
          selectableIndices.push(i)
        }
      }
      return { allRows, selectableIndices }
    }

    // 初始光标优先落在当前会话上。
    {
      const { allRows, selectableIndices } = computeSelectable()
      const curIdx = selectableIndices.findIndex((rowIdx) => {
        const row = allRows[rowIdx]
        return row?.kind === "session" && row.isCurrent
      })
      if (curIdx >= 0) selected = curIdx
    }

    emitKeypressEvents(input)
    input.setRawMode(true)
    input.resume()

    return await new Promise<ResumeChoice | undefined>((resolve) => {
      let settled = false
      const finish = (value: ResumeChoice | undefined) => {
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

      const reload = async (message: string) => {
        busy = true
        render()
        try {
          data = await callbacks.load()
          statusMessage = message
        } catch (error) {
          statusMessage = `Error: ${String(error)}`
        } finally {
          busy = false
          if (!settled) render()
        }
      }

      const runAction = async (fn: () => Promise<string>) => {
        if (busy) return
        busy = true
        render()
        try {
          const msg = await fn()
          data = await callbacks.load()
          statusMessage = msg
        } catch (error) {
          statusMessage = `Error: ${error instanceof Error ? error.message : String(error)}`
        } finally {
          busy = false
          if (!settled) render()
        }
      }

      const onKeypress = (
        text: string | undefined,
        key: { name?: string; ctrl?: boolean; meta?: boolean; sequence?: string },
      ) => {
        if (busy || isMouseSequence(text, key.sequence)) return

        if (mode === "confirm-delete") {
          if (key.name === "escape" || (key.ctrl && key.name === "c") || text?.toLowerCase() === "n") {
            mode = "list"
            targetId = undefined
            render()
            return
          }
          if (text?.toLowerCase() === "y" && targetId) {
            const idToDelete = targetId
            const label = targetLabel
            mode = "list"
            targetId = undefined
            void runAction(async () => {
              await callbacks.deleteArchived(idToDelete)
              return `Permanently deleted: ${label}`
            })
          }
          return
        }

        if (mode === "confirm-remove-workspace") {
          if (key.name === "escape" || (key.ctrl && key.name === "c") || text?.toLowerCase() === "n") {
            mode = "list"
            targetCwd = undefined
            render()
            return
          }
          if (text?.toLowerCase() === "y" && targetCwd) {
            const cwdToRemove = targetCwd
            const label = targetLabel
            mode = "list"
            targetCwd = undefined
            void runAction(async () => {
              const removed = await callbacks.removeWorkspace(cwdToRemove)
              if (!removed) return `Workspace was not registered: ${label}`
              const hasActive = data.activeSessions.some((s) => s.cwd === cwdToRemove)
              return hasActive
                ? `Removed workspace bookmark "${label}" (existing active sessions stay visible until archived).`
                : `Removed workspace: ${label}`
            })
          }
          return
        }

        if (mode === "rename" || mode === "new") {
          if (key.name === "escape" || (key.ctrl && key.name === "c")) {
            mode = "list"
            editBuffer = ""
            editCursor = 0
            render()
            return
          }
          if (key.name === "return") {
            const name = editBuffer.trim()
            if (mode === "new" && targetCwd) {
              finish({ kind: "new", cwd: targetCwd, name: name || "Untitled session" })
              return
            }
            if (mode === "rename" && targetId) {
              if (!name) {
                statusMessage = "Session name cannot be empty."
                render()
                return
              }
              const idToRename = targetId
              mode = "list"
              editBuffer = ""
              editCursor = 0
              void runAction(async () => {
                await callbacks.rename(idToRename, name)
                return `Renamed to: ${name}`
              })
              return
            }
          }
          if (key.name === "left") editCursor = moveCursorLeft(editBuffer, editCursor)
          else if (key.name === "right") editCursor = moveCursorRight(editBuffer, editCursor)
          else if (key.name === "backspace") {
            if (editCursor > 0) {
              const start = moveCursorLeft(editBuffer, editCursor)
              editBuffer = editBuffer.slice(0, start) + editBuffer.slice(editCursor)
              editCursor = start
            }
          } else if (key.name === "delete") {
            if (editCursor < editBuffer.length) {
              const end = moveCursorRight(editBuffer, editCursor)
              editBuffer = editBuffer.slice(0, editCursor) + editBuffer.slice(end)
            }
          } else if (text && !key.ctrl && !key.meta && isPrintableText(text)) {
            editBuffer = editBuffer.slice(0, editCursor) + text + editBuffer.slice(editCursor)
            editCursor += text.length
          }
          render()
          return
        }

        // List mode
        if (key.name === "escape" || (key.ctrl && key.name === "c")) {
          finish(undefined)
          return
        }
        if (key.name === "tab") {
          tab = tab === "active" ? "archived" : "active"
          selected = 0
          statusMessage = ""
          render()
          return
        }

        const { allRows, selectableIndices } = computeSelectable()
        selected = Math.max(0, Math.min(selected, Math.max(0, selectableIndices.length - 1)))
        const currentRow = selectableIndices[selected] !== undefined
          ? allRows[selectableIndices[selected]!]
          : undefined

        if (key.name === "up") {
          if (selectableIndices.length > 0) {
            selected = (selected - 1 + selectableIndices.length) % selectableIndices.length
          }
        } else if (key.name === "down") {
          if (selectableIndices.length > 0) {
            selected = (selected + 1) % selectableIndices.length
          }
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
          if (currentRow?.kind === "session") {
            if (tab === "archived") {
              statusMessage = "Press Ctrl+A to restore an archived session before resuming."
              render()
              return
            }
            finish({ kind: "open", id: currentRow.summary.id })
            return
          }
          if (currentRow?.kind === "workspace") {
            mode = "new"
            targetCwd = currentRow.cwd
            targetLabel = currentRow.title
            editBuffer = ""
            editCursor = 0
            statusMessage = ""
            render()
            return
          }
        } else if (key.ctrl && key.name === "n") {
          const cwd = currentRow?.kind === "workspace"
            ? currentRow.cwd
            : currentRow?.kind === "session"
              ? currentRow.summary.cwd
              : undefined
          if (cwd) {
            mode = "new"
            targetCwd = cwd
            targetLabel = cwd
            editBuffer = ""
            editCursor = 0
            statusMessage = ""
          }
        } else if (key.ctrl && key.name === "r") {
          if (currentRow?.kind === "session" && tab === "active") {
            mode = "rename"
            targetId = currentRow.summary.id
            targetLabel = currentRow.summary.name
            editBuffer = currentRow.summary.name
            editCursor = editBuffer.length
            statusMessage = ""
          } else {
            statusMessage = "Select an active session to rename."
          }
        } else if (key.ctrl && key.name === "a") {
          if (currentRow?.kind === "session") {
            const s = currentRow.summary
            if (tab === "active" && currentRow.isCurrent) {
              statusMessage = "Switch to another session before archiving the current one."
            } else {
              const nextArchived = tab === "active"
              void runAction(async () => {
                await callbacks.setArchived(s.id, nextArchived)
                return nextArchived ? `Archived: ${s.name}` : `Restored: ${s.name}`
              })
              return
            }
          }
        } else if (key.ctrl && key.name === "d") {
          if (currentRow?.kind === "workspace" && tab === "active") {
            const currentSession = data.activeSessions.find((s) => s.id === data.currentSessionId)
            if (currentSession?.cwd === currentRow.cwd) {
              statusMessage = "Switch to a session in another workspace before removing this workspace."
            } else {
              mode = "confirm-remove-workspace"
              targetCwd = currentRow.cwd
              targetLabel = currentRow.title
              statusMessage = ""
            }
          } else if (currentRow?.kind === "session" && tab === "archived") {
            mode = "confirm-delete"
            targetId = currentRow.summary.id
            targetLabel = currentRow.summary.name
            statusMessage = ""
          } else {
            statusMessage = "Select a workspace row to remove it, or switch to Archived (Tab) to delete a session."
          }
        } else if (key.ctrl && key.name === "l") {
          void reload("Refreshed.")
          return
        } else if (text && !key.ctrl && !key.meta && isPrintableText(text)) {
          filter = filter.slice(0, filterCursor) + text + filter.slice(filterCursor)
          filterCursor += text.length
          selected = 0
        }
        render()
      }

      const render = () => {
        if (settled) return
        const cols = this.columns()

        if (mode === "confirm-delete") {
          const lines = [
            "",
            this.theme.error("  Permanently delete archived session?"),
            "",
            `  Session: ${targetLabel}`,
            this.theme.muted("  This removes its JSONL log and subagent logs permanently (workspace files are untouched)."),
            "",
            this.theme.warning("  Press Y to confirm deletion, N or Esc to cancel"),
          ]
          writeFrame(this.write, lines, "\x1b[?25l")
          return
        }

        if (mode === "confirm-remove-workspace") {
          const lines = [
            "",
            this.theme.warning("  Remove workspace from Mini-Harness list?"),
            "",
            `  Workspace: ${targetLabel}  (${targetCwd ?? ""})`,
            this.theme.muted("  Only removes the saved workspace entry. Your folder and files on disk will NOT be deleted."),
            "",
            this.theme.warning("  Press Y to confirm removal, N or Esc to cancel"),
          ]
          writeFrame(this.write, lines, "\x1b[?25l")
          return
        }

        if (mode === "rename" || mode === "new") {
          const heading = mode === "rename"
            ? `  Rename session (${targetLabel})`
            : `  New session in ${targetLabel}`
          const lines = [
            "",
            this.theme.assistant(heading),
            "",
            this.theme.muted("  Session name"),
            "  > " + editBuffer,
            "",
            ...(statusMessage ? [this.theme.warning("  " + statusMessage), ""] : []),
            this.theme.muted("  Enter confirm  Esc cancel"),
          ]
          const column = Math.min(cols, 5 + displayWidth(editBuffer.slice(0, editCursor)))
          writeFrame(this.write, lines, `\x1b[5;${column}H\x1b[?25h`)
          return
        }

        const { allRows, selectableIndices } = computeSelectable()
        selected = Math.max(0, Math.min(selected, Math.max(0, selectableIndices.length - 1)))
        const selectedRowIdx = selectableIndices[selected] ?? -1

        const activeTag = tab === "active"
          ? this.theme.assistant(`[Active (${data.activeSessions.length})]`)
          : this.theme.muted(`Active (${data.activeSessions.length})`)
        const archivedTag = tab === "archived"
          ? this.theme.assistant(`[Archived (${data.archivedSessions.length})]`)
          : this.theme.muted(`Archived (${data.archivedSessions.length})`)

        const listHeight = Math.max(4, this.rows() - 9)
        const startRow = selectedRowIdx >= 0
          ? Math.max(0, Math.min(selectedRowIdx, allRows.length - listHeight))
          : 0
        const visibleRows = allRows.slice(startRow, startRow + listHeight)

        const renderedList = visibleRows.length > 0
          ? visibleRows.map((row, offset) => {
              const rowIdx = startRow + offset
              const isSelected = rowIdx === selectedRowIdx
              if (row.kind === "workspace") {
                const marker = isSelected ? ">" : " "
                const label = ` ${marker} ${row.title}  ${row.cwd}`
                if (isSelected) {
                  return this.theme.selected(
                    this.theme.assistant(fitDisplayWidth(label, cols)),
                  )
                }
                return this.theme.assistant(`   ${row.title}`) + "  " + this.theme.muted(row.cwd)
              }

              const marker = isSelected ? ">" : " "
              const badge = row.isCurrent ? " [current]" : ""
              const time = formatShortTime(row.summary.updatedAt)
              const shortId = row.summary.id.slice(-8)
              const line = `   ${marker} ${row.summary.name}${badge}  (${shortId} · ${time})`
              if (isSelected) {
                return this.theme.selected(fitDisplayWidth(line, cols))
              }
              return fitDisplayWidth(line, cols)
            })
          : [this.theme.muted(tab === "active" ? "  No matching active sessions." : "  No archived sessions.")]

        const hint = tab === "active"
          ? "  Type filter  Up/Down move  Enter resume/new  Ctrl+N new  Ctrl+R rename  Ctrl+A archive  Ctrl+D remove ws  Tab archived  Esc close"
          : "  Type filter  Up/Down move  Ctrl+A restore  Ctrl+D delete  Tab active  Esc close"

        const lines = [
          "",
          `  Workspaces & Sessions   ${activeTag}   ${archivedTag}`,
          this.theme.muted("  Filter: ") + filter,
          "",
          ...renderedList,
          "",
          ...(statusMessage ? [this.theme.warning("  " + statusMessage)] : []),
          this.theme.muted(hint),
        ]
        const column = Math.min(cols, 11 + displayWidth(filter.slice(0, filterCursor)))
        writeFrame(this.write, lines, `\x1b[3;${column}H\x1b[?25h`)
      }

      input.on("keypress", onKeypress)
      output.on("resize", render)
      signal.addEventListener("abort", onAbort, { once: true })
      render()
    })
  }
}

function formatShortTime(ms: number): string {
  if (!ms) return "new"
  const date = new Date(ms)
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  const hour = String(date.getHours()).padStart(2, "0")
  const min = String(date.getMinutes()).padStart(2, "0")
  return `${month}-${day} ${hour}:${min}`
}
