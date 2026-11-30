import assert from "node:assert/strict"
import { matchSlashCommands, parseSlashCommand } from "../tui/commands.js"
import { TuiRenderer } from "../tui/renderer.js"
import { TuiState } from "../tui/state.js"
import { displayWidth, isMouseSequence, moveCursorLeft, moveCursorRight } from "../tui/terminal.js"
import { createTuiTheme } from "../tui/theme.js"

// 1. UTF-16 surrogate pair safety (emoji / astral plane characters)
const state = new TuiState()
state.insert("hi🚀ok")
assert.equal(state.cursor, 6)
state.moveCursor(-1) // before 'k'
state.moveCursor(-1) // before 'o'
state.moveCursor(-1) // before '🚀' (must jump 2 UTF-16 code units!)
assert.equal(state.cursor, 2)
state.moveCursor(1) // after '🚀'
assert.equal(state.cursor, 4)
state.backspace() // deletes entire '🚀', not half surrogate
assert.equal(state.input, "hiok")
assert.equal(state.cursor, 2)

assert.equal(moveCursorLeft("a😀b", 3), 1)
assert.equal(moveCursorRight("a😀b", 1), 3)
assert.equal(displayWidth("中文hi"), 6)

// 2. Mouse sequence detection does not swallow normal semicolon text
assert.equal(isMouseSequence("12;34"), false)
assert.equal(isMouseSequence("100;200"), false)
assert.equal(isMouseSequence("0;12;34M"), true)
assert.equal(isMouseSequence(undefined, "\x1b[<0;10;20M"), true)

// 3. Soft gray selection highlight, flicker-free frame output, & multi-line notice wrapping
const theme = createTuiTheme(true)
assert.ok(theme.selected("row").includes("\x1b[48;5;238m"), "selected highlight should use soft dark gray")
let rendered = ""
const renderer = new TuiRenderer((chunk) => { rendered = chunk }, theme, () => 16, () => 70)
state.setNotice("Session: Test\nSession ID: session-123\nWorkspace: /tmp/demo")
renderer.render(state)
assert.ok(rendered.includes("Session ID: session-123"))
assert.ok(rendered.includes("Workspace: /tmp/demo"))
assert.ok(!rendered.includes("\x1b[2J"), "renderer must not emit full-screen clear \\x1b[2J (causes flicker)")
assert.ok(rendered.includes("\x1b[?2026h") && rendered.includes("\x1b[?2026l"), "renderer should wrap frame in synchronized output")

// 4. Claude Code-style slash command matching & menu rendering
assert.equal(matchSlashCommands("/").length, 10)
assert.equal(matchSlashCommands("/pr")[0]?.name, "/provider")
assert.equal(matchSlashCommands("/mo")[0]?.name, "/model")
assert.equal(matchSlashCommands("/re")[0]?.name, "/rename")
assert.deepEqual(matchSlashCommands("/rename foo"), [])
assert.deepEqual(parseSlashCommand("/rename"), { name: "/rename", arg: "" })
assert.deepEqual(parseSlashCommand("/rename  My Task "), { name: "/rename", arg: "My Task" })

state.setInput("/s")
assert.ok(state.activeSlashCommands().some((c) => c.name === "/status"))
renderer.render(state)
assert.ok(rendered.includes("/status"))
assert.ok(rendered.includes("/subagents"))

console.log("tui terminal and state acceptance passed")
