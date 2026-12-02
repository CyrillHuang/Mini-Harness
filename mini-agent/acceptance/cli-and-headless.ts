import "./isolated-home.js"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { CliUsageError, composeHeadlessPrompt, parseCliArgs } from "../cli.js"
import { WorkspaceRegistry } from "../core/workspace.js"
import { runHeadless } from "../headless.js"
import { llmPlugin } from "../llm/service.js"
import { SubagentService } from "../subagents/service.js"
import type { AssistantReply, Message } from "../types.js"

const acceptanceDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(acceptanceDir, "../..")
const binEntry = resolve(repoRoot, "bin/mini-agent.mjs")

// 1. Pure CLI argument parsing & validation
{
  const defaults = parseCliArgs([], "/work/project")
  assert.equal(defaults.help, false)
  assert.equal(defaults.cwd, "/work/project")
  assert.equal(defaults.sessionMode, "new")
  assert.equal(defaults.headless, false)
  assert.equal(defaults.json, false)

  const cont = parseCliArgs(["-c", "--cwd", "sub"], "/work")
  assert.equal(cont.sessionMode, "continue")
  assert.equal(cont.cwd, "/work/sub")

  const resumePicker = parseCliArgs(["-r"], "/work")
  assert.equal(resumePicker.sessionMode, "resume")
  assert.equal(resumePicker.sessionId, undefined)

  const resumeId = parseCliArgs(["--resume", "session-123"], "/work")
  assert.equal(resumeId.sessionMode, "resume")
  assert.equal(resumeId.sessionId, "session-123")

  const headless = parseCliArgs(
    ["-p", "Fix tests", "--json", "--provider", "deepseek", "--model", "deepseek-chat", "--mode", "auto", "--max-steps", "12"],
    "/work",
  )
  assert.equal(headless.headless, true)
  assert.equal(headless.prompt, "Fix tests")
  assert.equal(headless.json, true)
  assert.equal(headless.provider, "deepseek")
  assert.equal(headless.model, "deepseek-chat")
  assert.equal(headless.approvalMode, "auto")
  assert.equal(headless.maxSteps, 12)

  // Stdin-only print mode (-p with no inline value)
  const piped = parseCliArgs(["-p", "--json"], "/work")
  assert.equal(piped.headless, true)
  assert.equal(piped.prompt, undefined)
  assert.equal(piped.json, true)

  assert.equal(composeHeadlessPrompt("Analyze error", "TypeError: boom\n"), "Analyze error\n\n<stdin>\nTypeError: boom\n</stdin>")
  assert.equal(composeHeadlessPrompt(undefined, "raw stdin"), "raw stdin")
  assert.equal(composeHeadlessPrompt("  ", "  \n"), undefined)

  // Validation errors must throw CliUsageError (exitCode 2)
  for (const badArgs of [
    ["-c", "-r"],
    ["--json"],
    ["-p", "hi", "-r"],
    ["--provider", "unknown"],
    ["--mode", "yolo"],
    ["--max-steps", "0"],
    ["--unknown-flag"],
  ]) {
    assert.throws(
      () => parseCliArgs(badArgs, "/work"),
      (err: unknown) => err instanceof CliUsageError && err.exitCode === 2,
      `expected CliUsageError for ${JSON.stringify(badArgs)}`,
    )
  }
}

// 2. End-to-end Headless execution: plain text, NDJSON events, fail-closed approval, -c continue, and failure exit code
const ws = await mkdtemp(join(tmpdir(), "mini-agent-headless-ws-"))
try {
  await writeFile(join(ws, "sample.txt"), "hello headless\n", "utf8")

  const ctx = new Context()
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(llmPlugin)
  await ctx.plugin(SubagentService)

  let callCount = 0
  let seenTurn2History: Message[] = []
  let shouldThrow = false

  ctx.llm.registerAdapter("headless-mock", {
    model: "mock-model",
    contextWindow: 32768,
    async call(messages): Promise<AssistantReply> {
      if (shouldThrow) {
        throw new Error("simulated backend failure")
      }
      callCount += 1
      const last = messages.at(-1)

      // Turn 1 (plain text): read sample.txt then respond
      if (callCount === 1) {
        return {
          role: "assistant",
          text: "",
          toolCalls: [{ id: "hl-read-1", name: "read", arguments: JSON.stringify({ path: "sample.txt" }) }],
          usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, totalTokens: 120 },
        }
      }
      if (callCount === 2) {
        assert.ok(last?.role === "tool" && last.text.includes("hello headless"))
        return {
          role: "assistant",
          text: "Read sample.txt: hello headless",
          usage: { inputTokens: 140, cachedInputTokens: 100, outputTokens: 15, totalTokens: 155 },
        }
      }

      // Turn 2 (continue + --json + fail-closed write denial): attempt write without UI, observe denial, conclude
      if (callCount === 3) {
        seenTurn2History = [...messages]
        return {
          role: "assistant",
          text: "",
          toolCalls: [{
            id: "hl-write-1",
            name: "write",
            arguments: JSON.stringify({ path: "blocked.txt", content: "blocked" }),
          }],
          usage: { inputTokens: 200, cachedInputTokens: 140, outputTokens: 25, totalTokens: 225 },
        }
      }
      assert.ok(last?.role === "tool" && last.isError && last.text.includes("approval unavailable"))
      return {
        role: "assistant",
        text: "Write was blocked by fail-closed approval.",
        usage: { inputTokens: 240, cachedInputTokens: 200, outputTokens: 18, totalTokens: 258 },
      }
    },
  })

  const runtime = await installAgentRuntime(ctx, {
    provider: "headless-mock",
    policy: { mode: "default" },
  })

  // 2a. Plain text print mode
  let plainOut = ""
  let plainErr = ""
  const firstRun = await runHeadless(runtime.context, {
    cwd: ws,
    prompt: "Read sample.txt",
    sessionMode: "new",
    json: false,
    stdout: (chunk) => { plainOut += chunk },
    stderr: (chunk) => { plainErr += chunk },
  })
  assert.equal(firstRun.exitCode, 0)
  assert.equal(firstRun.ok, true)
  assert.equal(firstRun.steps, 2)
  assert.equal(firstRun.toolCalls, 1)
  assert.equal(firstRun.usage.inputTokens, 240)
  assert.equal(plainOut, "Read sample.txt: hello headless\n")
  assert.equal(plainErr, "")

  // 2b. Continue (-c) + --json NDJSON stream + fail-closed approval denial (no TTY hang!)
  let jsonOut = ""
  let jsonErr = ""
  const secondRun = await runHeadless(runtime.context, {
    cwd: ws,
    prompt: "Now try writing blocked.txt",
    sessionMode: "continue",
    json: true,
    stdout: (chunk) => { jsonOut += chunk },
    stderr: (chunk) => { jsonErr += chunk },
  })
  assert.equal(secondRun.exitCode, 0)
  assert.equal(secondRun.sessionId, firstRun.sessionId, "-c should resume the most recent session in cwd")
  assert.equal(jsonErr, "")
  assert.ok(
    seenTurn2History.some((m) => m.role === "assistant" && m.text.includes("hello headless")),
    "continued headless session should preserve Turn 1 context",
  )

  const events = jsonOut
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  const types = events.map((e) => e.type)
  assert.equal(types[0], "session")
  assert.equal(events[0]?.resumed, true)
  assert.ok(types.includes("turn_start"))
  assert.ok(types.includes("tool_call"))
  assert.ok(types.includes("approval_decided"))
  assert.ok(types.includes("tool_result"))
  assert.ok(types.includes("turn_end"))
  assert.equal(types.at(-1), "result")

  const approvalEvent = events.find((e) => e.type === "approval_decided")
  assert.equal(approvalEvent?.outcome, "unavailable", "headless default mode must fail-closed without TUI")
  const resultEvent = events.at(-1)
  assert.equal(resultEvent?.ok, true)
  assert.equal(resultEvent?.exitCode, 0)
  assert.equal(resultEvent?.toolCalls, 1)

  // 2c. Failure run returns non-zero exit code and writes diagnostic to stderr
  shouldThrow = true
  let failOut = ""
  let failErr = ""
  const failedRun = await runHeadless(runtime.context, {
    cwd: ws,
    prompt: "Trigger error",
    sessionMode: "new",
    json: false,
    stdout: (chunk) => { failOut += chunk },
    stderr: (chunk) => { failErr += chunk },
  })
  assert.equal(failedRun.exitCode, 1)
  assert.equal(failedRun.ok, false)
  assert.equal(failOut, "")
  assert.ok(failErr.includes("simulated backend failure"))

  // 2d. Empty untitled draft session must not pollute sessions.list() and is auto-discarded on switch
  const draft = runtime.context.sessions.create({ cwd: ws })
  runtime.context.sessions.select(draft.sessionId)
  const listWithDraft = await runtime.context.sessions.list(ws)
  assert.ok(!listWithDraft.some((s) => s.id === draft.sessionId), "empty draft session must not appear in session list")
  await runtime.context.sessions.restore(firstRun.sessionId)
  assert.equal(runtime.context.sessions.get(draft.sessionId), undefined, "switching away must discard empty draft session")

  await ctx.subagents.close()
  await runtime.dispose()
  await ctx.fiber.dispose()

  // 3. Global bin wrapper runs cleanly from an unrelated cwd (no local node_modules)
  const helpResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise) => {
    const child = spawn(process.execPath, [binEntry, "--help"], {
      cwd: ws,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8") })
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8") })
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }))
  })
  assert.equal(helpResult.code, 0, `bin --help failed: ${helpResult.stderr}`)
  assert.ok(helpResult.stdout.includes("--print"), "bin --help should print headless usage")
  assert.ok(helpResult.stdout.includes("--continue"), "bin --help should print -c/--continue usage")
} finally {
  await rm(ws, { recursive: true, force: true })
}

console.log("cli and headless acceptance passed")
