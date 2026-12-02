import assert from "node:assert/strict"
import { emitKeypressEvents } from "node:readline"
import { PassThrough } from "node:stream"
import { deriveSessionHistory } from "../session/history.js"
import { deriveMessages } from "../session/projection.js"
import type { LogEntry } from "../session/session.js"
import { matchSlashCommands, parseSlashCommand } from "../tui/commands.js"
import { renderMarkdownLines } from "../tui/markdown.js"
import { formatContextStatusBar, TuiRenderer } from "../tui/renderer.js"
import { buildResumeRows } from "../tui/resume-picker.js"
import {
  compactionToggleId,
  extractCompactedSummary,
  thinkingToggleId,
  TuiState,
} from "../tui/state.js"
import {
  CsiReassembler,
  displayWidth,
  isMouseSequence,
  isNewlineKey,
  layoutInputLines,
  moveCursorLeft,
  moveCursorRight,
  normalizeKeypress,
  type KeypressInfo,
} from "../tui/terminal.js"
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
assert.equal(matchSlashCommands("/").length, 19)
assert.equal(matchSlashCommands("/cl")[0]?.name, "/clear")
assert.equal(matchSlashCommands("/com")[0]?.name, "/compact")
assert.equal(matchSlashCommands("/un")[0]?.name, "/undo")
assert.equal(matchSlashCommands("/ef")[0]?.name, "/effort")
assert.equal(matchSlashCommands("/mod").map((c) => c.name).includes("/mode"), true)
assert.equal(matchSlashCommands("/sa")[0]?.name, "/sandbox")
assert.equal(matchSlashCommands("/per")[0]?.name, "/permissions")
assert.deepEqual(matchSlashCommands("/pro").slice(0, 2).map((c) => c.name), ["/prompt", "/provider"])
assert.equal(matchSlashCommands("/prom")[0]?.name, "/prompt")
assert.equal(matchSlashCommands("/prov")[0]?.name, "/provider")
assert.equal(matchSlashCommands("/mo")[0]?.name, "/model")
assert.equal(matchSlashCommands("/res")[0]?.name, "/resume")
assert.equal(matchSlashCommands("/ren")[0]?.name, "/rename")

// 5. /resume multi-workspace grouping and filtering
const resumeRows = buildResumeRows(
  {
    currentSessionId: "s1",
    workspaces: [
      { id: "w1", path: "/proj/alpha", title: "alpha" },
      { id: "w2", path: "/proj/beta", title: "beta" },
    ],
    activeSessions: [
      { id: "s1", name: "Fix auth", cwd: "/proj/alpha", delegationDepth: 0, filePath: "/tmp/s1.jsonl", createdAt: 1, updatedAt: 10 },
      { id: "s2", name: "Add tests", cwd: "/proj/beta", delegationDepth: 0, filePath: "/tmp/s2.jsonl", createdAt: 2, updatedAt: 20 },
    ],
    archivedSessions: [
      { id: "s3", name: "Old spike", cwd: "/proj/alpha", delegationDepth: 0, filePath: "/tmp/s3.jsonl", createdAt: 1, updatedAt: 5, archivedAt: 9 },
    ],
  },
  "active",
  "beta",
)
assert.equal(resumeRows.length, 2)
assert.equal(resumeRows[0]?.kind, "workspace")
assert.equal(resumeRows[1]?.kind, "session")
assert.equal(resumeRows[1]?.kind === "session" ? resumeRows[1].summary.id : "", "s2")
assert.deepEqual(matchSlashCommands("/rename foo"), [])
assert.deepEqual(parseSlashCommand("/rename"), { name: "/rename", arg: "" })
assert.deepEqual(parseSlashCommand("/rename  My Task "), { name: "/rename", arg: "My Task" })

state.setInput("/s")
assert.ok(state.activeSlashCommands().some((c) => c.name === "/status"))
renderer.render(state)
assert.ok(rendered.includes("/status"))
assert.ok(rendered.includes("/subagents"))

// 6. Multi-line / wrapped CJK input layout & exact cursor tracking
const wrapped = layoutInputLines("中文测试内容超过第一行长度", 13, 18)
assert.equal(wrapped.lines.length, 2)
assert.equal(wrapped.lines[0], "> 中文测试内容超")
assert.equal(wrapped.lines[1], "  过第一行长度")
assert.equal(wrapped.cursorRow, 1)
assert.equal(wrapped.cursorCol, 2 + displayWidth("过第一行长度") + 1)

const explicit = layoutInputLines("first line\nsecond", 17, 40)
assert.deepEqual(explicit.lines, ["> first line", "  second"])
assert.equal(explicit.cursorRow, 1)
assert.equal(explicit.cursorCol, 9)

const midCursor = layoutInputLines("first line\nsecond", 10, 40)
assert.equal(midCursor.cursorRow, 0)
assert.equal(midCursor.cursorCol, 13)

// Renderer places cursor inside rounded composer box on wrapped line at exact column
const longState = new TuiState()
longState.setInput("中文测试内容超过第一行长度")
let multiFrame = ""
const narrowRenderer = new TuiRenderer((chunk) => { multiFrame = chunk }, theme, () => 12, () => 18)
narrowRenderer.render(longState)
assert.ok(multiFrame.includes("╭") && multiFrame.includes("╰"), "composer should render rounded border")
// totalRows=12, innerColumns=14 (contentWidth=11 -> 5 CJK chars/row -> 3 visual rows), footer=5 rows -> height=7, row=7+2+2=11, col=2+9=11
assert.ok(multiFrame.includes("\x1b[11;11H"), `expected cursor at row 11 col 11, got: ${JSON.stringify(multiFrame.slice(-40))}`)

// 7. Kitty CSI-u (including NumLock/CapsLock 3-digit modifiers, subparams, modifyOtherKeys) & Bracketed Paste via real Node readline
const shiftEnter = normalizeKeypress(undefined, { sequence: "\x1b[13;2u" })
assert.ok(shiftEnter)
assert.equal(shiftEnter.key.name, "return")
assert.equal(shiftEnter.key.shift, true)
assert.equal(isNewlineKey(shiftEnter.key), true)
assert.equal(isNewlineKey({ name: "return", shift: false, meta: false }), false)
assert.equal(isNewlineKey({ name: "enter", sequence: "\n" }), true)
assert.equal(isNewlineKey({ name: "return", meta: true, sequence: "\x1b\r" }), true)

const ctrlC = normalizeKeypress(undefined, { sequence: "\x1b[99;5u" })
assert.ok(ctrlC)
assert.equal(ctrlC.key.name, "c")
assert.equal(ctrlC.key.ctrl, true)
const esc = normalizeKeypress(undefined, { sequence: "\x1b[27u" })
assert.ok(esc)
assert.equal(esc.key.name, "escape")

// End-to-end through Node's actual emitKeypressEvents + CsiReassembler
const stream = new PassThrough()
emitKeypressEvents(stream)
const reassembler = new CsiReassembler()
const events: Array<{ text: string | undefined; key: KeypressInfo }> = []
stream.on("keypress", (text: string | undefined, key: KeypressInfo) => {
  const assembled = reassembler.feed(text, key)
  if (!assembled) return
  if (assembled.key.name === "paste-start" || assembled.key.name === "paste-end") {
    events.push(assembled)
    return
  }
  const normalized = normalizeKeypress(assembled.text, assembled.key)
  if (normalized) events.push(normalized)
})

// NumLock + Shift + Enter (\x1b[13;130u) used to leak "0u"!
stream.write("\x1b[13;130u")
assert.equal(events.length, 1, `NumLock+Shift+Enter must emit 1 event, got ${JSON.stringify(events)}`)
assert.equal(events[0]?.key.name, "return")
assert.equal(events[0]?.key.shift, true)
assert.equal(isNewlineKey(events[0]!.key), true)

// NumLock + plain Enter (\x1b[13;129u) must submit (not newline)
events.length = 0
stream.write("\x1b[13;129u")
assert.equal(events.length, 1)
assert.equal(events[0]?.key.name, "return")
assert.equal(events[0]?.key.shift, false)
assert.equal(isNewlineKey(events[0]!.key), false)

// Multi-param CSI-u (\x1b[13;2;0u, \x1b[13;2:0u) & xterm modifyOtherKeys (\x1b[27;2;13~)
for (const seq of ["\x1b[13;2;0u", "\x1b[13;2:0u", "\x1b[27;2;13~"]) {
  events.length = 0
  stream.write(seq)
  assert.equal(events.length, 1, `sequence ${JSON.stringify(seq)} leaked chars: ${JSON.stringify(events)}`)
  assert.equal(isNewlineKey(events[0]!.key), true)
}

// Key release (\x1b[13;2:3u) and private CSI query response (\x1b[?0u) must be ignored cleanly
events.length = 0
stream.write("\x1b[13;2:3u\x1b[?0u")
assert.equal(events.length, 0, `release / private CSI must not leak: ${JSON.stringify(events)}`)

// Bracketed paste wraps multi-line paste in paste-start / paste-end
events.length = 0
stream.write("\x1b[200~line1\r\nline2\x1b[201~")
assert.equal(events[0]?.key.name, "paste-start")
assert.equal(events.at(-1)?.key.name, "paste-end")

// 8. Live streaming reasoning & auto-collapsed expandable thinking block
const thinkState = new TuiState()
let thinkFrame = ""
const thinkRenderer = new TuiRenderer((chunk) => { thinkFrame = chunk }, createTuiTheme(false), () => 24, () => 80)
thinkState.begin("Solve puzzle")
thinkState.append({ reasoning: "Step A: analyze constraints\nStep B: check edge cases" })
thinkRenderer.render(thinkState)
assert.ok(thinkFrame.includes("thinking..."), "live reasoning should render while streaming")
assert.ok(thinkFrame.includes("Step A: analyze constraints"))

// After completion, thinking auto-collapses into a single toggleable line
thinkState.sync(
  [
    { role: "user", text: "Solve puzzle" },
    { role: "assistant", text: "Answer is 42.", reasoning: "Step A: analyze constraints\nStep B: check edge cases" },
  ],
  [{ seq: 1, time: Date.now(), type: "assistant/message", data: { role: "assistant", text: "Answer is 42." }, surfaceOp: "append" }],
)
thinkState.finish({ kind: "completed" })
thinkRenderer.render(thinkState)
assert.ok(thinkFrame.includes("> thinking ("), "completed reasoning should auto-collapse")
assert.ok(!thinkFrame.includes("Step A: analyze constraints"), "collapsed reasoning must hide body")
assert.ok(thinkFrame.includes("Answer is 42."))

// Toggling thinking block expands full reasoning content
thinkState.toggleTool(thinkingToggleId(1))
thinkRenderer.render(thinkState)
assert.ok(thinkFrame.includes("v thinking ("))
assert.ok(thinkFrame.includes("│ Step A: analyze constraints"))

// 9. Context usage progress bar (estimated vs usage-anchored, cache %, color thresholds)
const plainTheme = createTuiTheme(false)
const estBar = formatContextStatusBar(
  {
    provider: "deepseek",
    model: "deepseek-chat",
    effort: "high",
    usedTokens: 1500,
    contextWindow: 65536,
    ratio: 1500 / 65536,
    baselineKind: "estimated",
  },
  80,
  plainTheme,
)
assert.ok(estBar.includes("deepseek-chat · high"))
assert.ok(estBar.includes("(~1.5k/65.5k)"))

const anchoredBar = formatContextStatusBar(
  {
    provider: "deepseek",
    model: "deepseek-chat",
    effort: "high",
    usedTokens: 45875,
    contextWindow: 65536,
    ratio: 0.7,
    baselineKind: "usage",
    cacheHitRatio: 0.82,
  },
  80,
  theme,
)
assert.ok(anchoredBar.includes("\x1b[38;2;229;181;103m"), "60-79% usage should paint TrueColor amber warning")
assert.ok(anchoredBar.includes("(45.9k/65.5k · cache 82%)"))

const highBar = formatContextStatusBar(
  {
    provider: "deepseek",
    model: "deepseek-chat",
    effort: "max",
    usedTokens: 56000,
    contextWindow: 65536,
    ratio: 0.85,
    baselineKind: "usage",
  },
  80,
  theme,
)
assert.ok(highBar.includes("\x1b[38;2;206;114;126m"), ">= 80% usage should paint TrueColor coral error")

thinkState.setContextUsage({
  provider: "deepseek",
  model: "deepseek-chat",
  effort: "high",
  approvalMode: "auto",
  sandboxLabel: "sandbox:ws",
  usedTokens: 24800,
  contextWindow: 65536,
  ratio: 0.38,
  baselineKind: "usage",
  cacheHitRatio: 0.82,
})
const wideRenderer = new TuiRenderer((chunk) => { thinkFrame = chunk }, createTuiTheme(false), () => 24, () => 96)
wideRenderer.render(thinkState)
assert.ok(thinkFrame.includes("deepseek-chat · high · auto · sandbox:ws"))
assert.ok(thinkFrame.includes("━━━━────── 38% (24.8k/65.5k · cache 82%)"))

// 10. Standard CommonMark + GFM AST Markdown renderer (marked.lexer + CJK terminal layout)
const mdSample = [
  "## 修复说明",
  "",
  "**原因**: `a < b && \"ok\"` 且包含 ~~旧方案~~ 与转义 \\*星号\\*。",
  "",
  "```js",
  "// 关键：持续请求下一帧",
  "requestAnimationFrame(frame);",
  "```",
  "",
  "- [x] 已完成任务",
  "  - 嵌套子条目",
  "- [ ] 待办任务",
  "",
  "| 模块 | 说明 | 状态 |",
  "| :--- | :--- | ---: |",
  "| P0-1 | `/undo` 回滚 | 已完成 |",
  "| P0-2 | 行号与 Diff | 已完成 |",
].join("\n")

const mdColorLines = renderMarkdownLines(mdSample, 80, theme).join("\n")
const mdPlainLines = renderMarkdownLines(mdSample, 80, plainTheme).join("\n")
assert.ok(!mdPlainLines.includes("**原因**"), "markdown renderer should strip raw ** bold markers")
assert.ok(!mdPlainLines.includes("~~旧方案~~"), "GFM strikethrough markers should be parsed")
assert.ok(mdPlainLines.includes("旧方案"), "strikethrough text should remain visible")
assert.ok(mdColorLines.includes("\x1b[9m"), "GFM strikethrough should emit ANSI SGR 9")
assert.ok(mdPlainLines.includes("a < b && \"ok\""), "HTML entities in codespan must be decoded for terminal display")
assert.ok(mdPlainLines.includes("*星号*") && !mdPlainLines.includes("\\*"), "CommonMark escapes must unescape cleanly")
assert.ok(!mdPlainLines.includes("```js"), "fenced code block should replace raw ```js fence with box border")
assert.ok(mdPlainLines.includes("╭─ js"), "fenced code block should show language header")
assert.ok(mdPlainLines.includes("│ requestAnimationFrame(frame);"), "fenced code body should render inside vertical guide")
assert.ok(mdPlainLines.includes("☑ 已完成任务"), "GFM checked task item should render ☑")
assert.ok(mdPlainLines.includes("☐ 待办任务"), "GFM unchecked task item should render ☐")
assert.ok(mdPlainLines.includes("  • 嵌套子条目"), "nested list item should indent cleanly")
assert.ok(mdPlainLines.includes("╭") && mdPlainLines.includes("┼") && mdPlainLines.includes("╯"), "GFM table should draw box borders")
// Every rendered GFM table row must have identical CJK display width!
const tableLines = mdPlainLines.split("\n").filter((line) => line.startsWith("╭") || line.startsWith("│") || line.startsWith("├") || line.startsWith("╰"))
assert.ok(tableLines.length >= 6, `expected drawn GFM table rows, got: ${mdPlainLines}`)
const tableWidth = displayWidth(tableLines[0]!)
for (const row of tableLines) {
  assert.equal(displayWidth(row), tableWidth, `CJK table row misaligned: "${row}"`)
}
assert.ok(mdColorLines.includes("\x1b[1m"), "bold/heading text should emit ANSI bold")
assert.ok(
  mdColorLines.includes("\x1b[48;2;40;46;56m\x1b[38;2;130;192;235ma < b && \"ok\"\x1b[0m"),
  "inline code should render styled pill with decoded entities",
)

// Streaming unclosed fence & unclosed inline backtick must not crash or corrupt text
const streamingPartial = renderMarkdownLines("正在输入 `half_code\n\n```ts\nconst x = 1", 80, plainTheme).join("\n")
assert.ok(streamingPartial.includes("`half_code"))
assert.ok(streamingPartial.includes("│ const x = 1"))
assert.ok(!streamingPartial.includes("╰───"), "unclosed streaming code fence should omit bottom border until closed")

// 11. Live compaction indicators & collapsible compacted-summary history card
const compactUiState = new TuiState()
compactUiState.begin("Long task")
compactUiState.setCompacting("Auto-compacting context...")
let compactFrame = ""
const compactRenderer = new TuiRenderer((chunk) => { compactFrame = chunk }, createTuiTheme(false), () => 24, () => 90)
compactRenderer.render(compactUiState)
assert.ok(compactFrame.includes("● Auto-compacting context…"), "composer badge should show Auto-compacting context")
assert.ok(compactFrame.includes("● Auto-compacting context..."), "chat stream should show live compaction status")

compactUiState.setCompacting("Compacting context...")
compactRenderer.render(compactUiState)
assert.ok(compactFrame.includes("● Compacting context…"), "manual compact should show Compacting context badge")
assert.ok(compactFrame.includes("● Compacting context..."), "manual compact should show live status in chat stream")

assert.equal(
  extractCompactedSummary("<compacted-summary>\nKey progress here\n</compacted-summary>"),
  "Key progress here",
)
assert.equal(extractCompactedSummary("normal user message"), undefined)

const summaryState = new TuiState()
summaryState.sync([
  {
    role: "user",
    text: "<compacted-summary>\n## Goal\n- Fixed animation loop in `pelican.html`\n</compacted-summary>",
  },
  { role: "assistant", text: "Continuing from the compacted state." },
])
assert.deepEqual(summaryState.expandableIds(), [compactionToggleId(0)])
assert.equal(summaryState.focusedToolId, compactionToggleId(0))

let summaryFrame = ""
const summaryRenderer = new TuiRenderer((chunk) => { summaryFrame = chunk }, createTuiTheme(false), () => 24, () => 90)
summaryRenderer.render(summaryState)
assert.ok(summaryFrame.includes("● > Context compacted (Ctrl+E to expand)"), "collapsed summary should render compact prompt")
assert.ok(!summaryFrame.includes("<compacted-summary>"), "raw XML tag should never be shown")
assert.ok(!summaryFrame.includes("Fixed animation loop"), "summary body should stay hidden while collapsed")

summaryState.toggleTool(compactionToggleId(0))
summaryRenderer.render(summaryState)
assert.ok(summaryFrame.includes("● v Context compacted (Ctrl+E to collapse)"), "expanded header should flip chevron")
assert.ok(summaryFrame.includes("│ Fixed animation loop") || summaryFrame.includes("Fixed animation loop"), "expanded card should show summary body")
assert.ok(!summaryFrame.includes("<compacted-summary>"), "expanded card should omit raw wrapper tags")
assert.ok(!summaryFrame.includes("shadowed"), "expanded card should not list compacted message metadata")

// 12. Dedicated SessionHistory (Layer 3) isolates display history from Model View (Layer 2):
//     preserves compacted old turns, supports multiple compactions in place, and respects /undo & failed compactions.
const chronoEntries: LogEntry[] = [
  { seq: 0, time: 1, type: "session/start", data: { sessionId: "s1", sessionName: "s1", cwd: "/tmp" } },
  { seq: 1, time: 2, type: "turn/start", data: { turn: 1 } },
  { seq: 2, time: 3, type: "user/message", surfaceOp: "append", data: { role: "user", text: "Old turn 1" } },
  { seq: 3, time: 4, type: "assistant/message", surfaceOp: "append", data: { role: "assistant", text: "Old reply 1" } },
  { seq: 4, time: 5, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
  { seq: 5, time: 6, type: "turn/start", data: { turn: 2 } },
  { seq: 6, time: 7, type: "user/message", surfaceOp: "append", data: { role: "user", text: "Retry current turn" } },
  { seq: 7, time: 8, type: "assistant/message", surfaceOp: "append", data: { role: "assistant", text: "Step before compaction" } },
  { seq: 8, time: 9, type: "compaction/start", data: { compactionId: "compaction-1", turn: 2 } },
  {
    seq: 9,
    time: 10,
    type: "compaction/summary",
    data: {
      compactionId: "compaction-1",
      summary: "First compaction summary",
      shadowedRange: { start: 2, end: 3 },
      shadowedSeqs: [2, 3],
    },
  },
  {
    seq: 10,
    time: 11,
    type: "user/message",
    surfaceOp: { op: "replace", start: 2, end: 3 },
    data: { role: "user", text: "<compacted-summary>\nFirst compaction summary\n</compacted-summary>" },
  },
  { seq: 11, time: 12, type: "compaction/end", data: { compactionId: "compaction-1", turn: 2 } },
  { seq: 12, time: 13, type: "assistant/message", surfaceOp: "append", data: { role: "assistant", text: "Step after compaction 1" } },
  // Second compaction absorbs compaction-1 and turn 2's earlier messages in Layer 2
  { seq: 13, time: 14, type: "compaction/start", data: { compactionId: "compaction-2", turn: 2 } },
  {
    seq: 14,
    time: 15,
    type: "compaction/summary",
    data: {
      compactionId: "compaction-2",
      summary: "Second cumulative summary",
      shadowedRange: { start: 10, end: 7 },
      shadowedSeqs: [10, 6, 7],
    },
  },
  {
    seq: 15,
    time: 16,
    type: "user/message",
    surfaceOp: { op: "replace", start: 10, end: 7 },
    data: { role: "user", text: "<compacted-summary>\nSecond cumulative summary\n</compacted-summary>" },
  },
  { seq: 16, time: 17, type: "compaction/end", data: { compactionId: "compaction-2", turn: 2 } },
  { seq: 17, time: 18, type: "assistant/message", surfaceOp: "append", data: { role: "assistant", text: "Step after compaction 2" } },
  { seq: 18, time: 19, type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } },
  // Failed compaction must not appear in SessionHistory
  { seq: 19, time: 20, type: "compaction/start", data: { compactionId: "compaction-failed", turn: null } },
  {
    seq: 20,
    time: 21,
    type: "compaction/summary",
    data: {
      compactionId: "compaction-failed",
      summary: "Should not appear",
      shadowedRange: { start: 15, end: 15 },
      shadowedSeqs: [15],
    },
  },
  { seq: 21, time: 22, type: "compaction/end", data: { compactionId: "compaction-failed", turn: null, error: "interrupted" } },
  // Undone turn must be excluded from both Layer 2 and Layer 3
  { seq: 22, time: 23, type: "turn/start", data: { turn: 3 } },
  { seq: 23, time: 24, type: "user/message", surfaceOp: "append", data: { role: "user", text: "Undone prompt" } },
  { seq: 24, time: 25, type: "assistant/message", surfaceOp: "append", data: { role: "assistant", text: "Undone reply" } },
  { seq: 25, time: 26, type: "turn/end", data: { turn: 3, reason: { kind: "completed" } } },
  { seq: 26, time: 27, type: "turn/undo", data: { turn: 3, restoredFiles: [] } },
]

// Layer 2 (Model View): old turns & first summary are hidden behind the latest summary
const modelMessages = deriveMessages(chronoEntries)
assert.equal(modelMessages.length, 3, "model view should only have summary-2 + retained + latest step")
assert.ok(
  modelMessages[0]?.role === "user" && modelMessages[0].text.includes("Second cumulative summary"),
  "model context must keep latest compacted summary at index 0",
)
assert.ok(!modelMessages.some((m) => m.text.includes("Old turn 1")), "old turn must be hidden from model context")
assert.ok(!modelMessages.some((m) => m.text.includes("Undone prompt")), "undone turn must be hidden from model context")

// Layer 3 (SessionHistory): preserves all non-undone turns + both compaction dividers in chronological order
const displayHistory = deriveSessionHistory(chronoEntries)
assert.equal(
  displayHistory.filter((item) => item.kind === "compaction").length,
  2,
  "SessionHistory should retain both succeeded compactions and ignore failed one",
)
assert.ok(
  !displayHistory.some((item) => item.kind === "message" && item.message.text.includes("Undone")),
  "SessionHistory must omit undone turns",
)

const chronoState = new TuiState()
chronoState.syncHistory(displayHistory, chronoEntries)
let chronoFrame = ""
const chronoRenderer = new TuiRenderer((chunk) => { chronoFrame = chunk }, createTuiTheme(false), () => 40, () => 90)
chronoRenderer.render(chronoState)

const oldTurnIdx = chronoFrame.indexOf("Old turn 1")
const beforeIdx = chronoFrame.indexOf("Step before compaction")
const firstMarkerIdx = chronoFrame.indexOf("● > Context compacted (Ctrl+E to expand)")
const after1Idx = chronoFrame.indexOf("Step after compaction 1")
const secondMarkerIdx = chronoFrame.indexOf("● > Context compacted (Ctrl+E to expand)", firstMarkerIdx + 1)
const after2Idx = chronoFrame.indexOf("Step after compaction 2")
assert.ok(oldTurnIdx >= 0 && oldTurnIdx < beforeIdx, "old compacted turn must remain visible in TUI history")
assert.ok(firstMarkerIdx > beforeIdx && after1Idx > firstMarkerIdx, "first compaction divider must sit between pre- and post-compaction steps")
assert.ok(secondMarkerIdx > after1Idx && after2Idx > secondMarkerIdx, "second compaction divider must sit at its own chronological trigger point")
assert.ok(!chronoFrame.includes("First compaction summary"), "summary #1 should stay hidden until expanded")
assert.ok(!chronoFrame.includes("Second cumulative summary"), "summary #2 should stay hidden until expanded")
assert.ok(!chronoFrame.includes("Should not appear"), "failed compaction summary must not render")

assert.deepEqual(chronoState.expandableIds(), ["compaction-1", "compaction-2"])
chronoState.toggleTool("compaction-1")
chronoRenderer.render(chronoState)
const expanded1Idx = chronoFrame.indexOf("First compaction summary")
assert.ok(expanded1Idx > beforeIdx && expanded1Idx < chronoFrame.indexOf("Step after compaction 1"), "expanding compaction-1 should show only summary #1 in place")
assert.ok(!chronoFrame.includes("Second cumulative summary"), "compaction-2 should remain collapsed independently")

// 13. Composer hint bar, latest-tool default focus, and viewport follow on focus movement
const focusState = new TuiState()
const fillerLines = Array.from({ length: 18 }, (_, i) => `Filler line ${i + 1}`).join("\n")
focusState.sync([
  { role: "user", text: "First task" },
  {
    role: "assistant",
    text: "",
    toolCalls: [{ id: "tool-top", name: "read", arguments: JSON.stringify({ path: "top.ts" }) }],
  },
  { role: "tool", toolCallId: "tool-top", text: "top content", isError: false },
  { role: "assistant", text: fillerLines },
  { role: "user", text: "Second task" },
  {
    role: "assistant",
    text: "",
    toolCalls: [{ id: "tool-bottom", name: "read", arguments: JSON.stringify({ path: "bottom.ts" }) }],
  },
  { role: "tool", toolCallId: "tool-bottom", text: "bottom content", isError: false },
  { role: "assistant", text: "All done.", reasoning: "final wrap-up thinking" },
])

// Default focus selects the most recent tool call even when followed by final reasoning
assert.equal(focusState.focusedToolId, "tool-bottom", "default focus should pick latest tool over trailing thinking")
assert.equal(focusState.latestToolOrExpandableId(), "tool-bottom")

let focusFrame = ""
const focusRenderer = new TuiRenderer((chunk) => { focusFrame = chunk }, createTuiTheme(false), () => 14, () => 100)
focusRenderer.render(focusState)
assert.ok(focusFrame.includes("Tab/Shift+Tab focus"), "composer bar should show Tab/Shift+Tab hint")
assert.ok(!focusFrame.includes("Shift+Enter"), "composer bar should omit Shift+Enter hint")
assert.ok(!focusFrame.includes("Enter to bottom"), "scroll-to-bottom hint should stay hidden at bottom")
assert.ok(focusFrame.includes("bottom.ts"), "bottom tool should be visible initially")
assert.ok(!focusFrame.includes("top.ts"), "top tool should start off-screen above viewport")

// Moving focus up to off-screen tool-top scrolls viewport to reveal it and shows Enter-to-bottom hint
focusState.focusedToolId = "tool-top"
focusState.revealFocus = true
focusRenderer.render(focusState)
assert.equal(focusState.revealFocus, false, "revealFocus flag should be consumed on render")
assert.ok(focusFrame.includes("top.ts"), "viewport should scroll up to follow focus to top tool")
assert.ok(focusState.scrollOffset > 0)
assert.ok(focusFrame.includes("↓ Enter to bottom"), "scrolled-up idle frame should show Enter-to-bottom hint")

// While running and scrolled up, running hint bar should include Enter bottom
focusState.running = true
focusRenderer.render(focusState)
assert.ok(focusFrame.includes("Enter bottom"), "scrolled-up running frame should show Enter bottom hint")
focusState.running = false

// Manual scrolling back to bottom hides the Enter-to-bottom hint and does not yank viewport back
focusState.scrollOffset = 0
focusRenderer.render(focusState)
assert.ok(!focusFrame.includes("Enter to bottom"), "returning to bottom should hide Enter-to-bottom hint")
assert.ok(focusFrame.includes("bottom.ts"), "manual scroll to bottom should stay at bottom")
assert.ok(!focusFrame.includes("top.ts"), "manual scroll should not snap back to focused top tool")

// Moving focus back down to tool-bottom after scrolling to top scrolls viewport down to reveal it
focusState.scrollToTop()
focusRenderer.render(focusState)
assert.ok(focusFrame.includes("top.ts"))
focusState.focusedToolId = "tool-bottom"
focusState.revealFocus = true
focusRenderer.render(focusState)
assert.ok(focusFrame.includes("bottom.ts"), "viewport should scroll down to follow focus to bottom tool")

console.log("tui terminal and state acceptance passed")
