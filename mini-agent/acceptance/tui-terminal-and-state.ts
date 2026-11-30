import assert from "node:assert/strict"
import { TuiState } from "../tui/state.js"
import { displayWidth, isMouseSequence, moveCursorLeft, moveCursorRight } from "../tui/terminal.js"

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

console.log("tui terminal and state acceptance passed")
