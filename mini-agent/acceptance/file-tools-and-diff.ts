import "./isolated-home.js"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { WorkspaceRegistry } from "../core/workspace.js"
import { createOpenAICompatibleRequest } from "../llm/openai-compatible.js"
import { llmPlugin } from "../llm/service.js"
import { createTokenMeter } from "../session/token-meter.js"
import { applyToolOutputPruning } from "../session/tool-pruning.js"
import { buildUnifiedDiff } from "../tools/diff.js"
import type { ApprovalRequest } from "../tools/permission.js"
import { saveApprovalMode } from "../tools/permission-rules.js"
import { TuiRenderer } from "../tui/renderer.js"
import { TuiState } from "../tui/state.js"
import { createTuiTheme } from "../tui/theme.js"
import type { AssistantReply } from "../types.js"

const ws = await mkdtemp(join(tmpdir(), "mini-agent-file-diff-"))

try {
  saveApprovalMode("default")

  const appFile = join(ws, "src-app.ts")
  await writeFile(
    appFile,
    [
      "export function greet(name: string) {",
      "  const prefix = 'Hello'",
      "  return `${prefix}, ${name}!`",
      "}",
      "",
      "export const VERSION = 1",
      "",
    ].join("\n"),
    "utf8",
  )
  await writeFile(join(ws, "empty.txt"), "", "utf8")

  const ctx = new Context()
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(llmPlugin)

  const scripted: Array<() => Promise<AssistantReply>> = []
  ctx.llm.registerAdapter("diff-test", {
    model: "diff-model",
    async call(): Promise<AssistantReply> {
      const next = scripted.shift()
      if (!next) throw new Error("Unexpected LLM call")
      return next()
    },
  })

  const runtime = await installAgentRuntime(ctx, { provider: "diff-test" })
  const rctx = runtime.context

  let approvalPrompts = 0
  let lastApprovalRequest: ApprovalRequest | undefined
  rctx.on("approval/request", async (req) => {
    approvalPrompts += 1
    lastApprovalRequest = req
    return "allowed-once"
  })

  const session = rctx.sessions.create({ cwd: ws, name: "File Tools Test" })
  rctx.sessions.select(session.sessionId)

  // 1. Blind edit & blind overwrite of existing file MUST be blocked BEFORE prompting approval
  const blindEdit = await rctx.toolRegistry.execute(
    {
      id: "blind-e1",
      name: "edit",
      arguments: JSON.stringify({
        path: "src-app.ts",
        oldText: "VERSION = 1",
        newText: "VERSION = 2",
      }),
    },
    { cwd: ws },
  )
  assert.equal(blindEdit.isError, true)
  assert.ok(blindEdit.text.includes("before reading it"))
  assert.equal(approvalPrompts, 0, "blind edit must fail before triggering approval popup")

  const blindWrite = await rctx.toolRegistry.execute(
    {
      id: "blind-w1",
      name: "write",
      arguments: JSON.stringify({
        path: "src-app.ts",
        content: "clobbered\n",
      }),
    },
    { cwd: ws },
  )
  assert.equal(blindWrite.isError, true)
  assert.ok(blindWrite.text.includes("before reading it"))
  assert.equal(approvalPrompts, 0, "blind write to existing file must fail before approval popup")

  // 2. Writing a brand-new file is allowed without prior read and injects previewDiff on ApprovalRequest
  const createRes = await rctx.toolRegistry.execute(
    {
      id: "new-w1",
      name: "write",
      arguments: JSON.stringify({
        path: "created.ts",
        content: "export const flag = true\nexport const count = 0\n",
      }),
    },
    { cwd: ws },
  )
  assert.equal(createRes.isError, false)
  assert.equal(approvalPrompts, 1)
  assert.ok(createRes.text.includes("Created created.ts (+2 -0)"))
  assert.ok(createRes.text.includes("+export const flag = true"))
  assert.ok(lastApprovalRequest?.previewDiff?.includes("Created created.ts (+2 -0)"))

  // 3. read returns 1-based line numbers (and "(empty file)" for 0-byte files)
  const emptyRead = await rctx.toolRegistry.execute(
    { id: "r-empty", name: "read", arguments: JSON.stringify({ path: "empty.txt" }) },
    { cwd: ws },
  )
  assert.equal(emptyRead.isError, false)
  assert.equal(emptyRead.text, "(empty file)")

  const pagedRead = await rctx.toolRegistry.execute(
    {
      id: "r-paged",
      name: "read",
      arguments: JSON.stringify({ path: "src-app.ts", offset: 2, limit: 2 }),
    },
    { cwd: ws },
  )
  assert.equal(pagedRead.isError, false)
  assert.ok(pagedRead.text.includes("2 |   const prefix = 'Hello'"))
  assert.ok(pagedRead.text.includes("3 |   return `${prefix}, ${name}!`"))

  // 4. External modification after read (even within same millisecond!) is caught by content hash
  const beforeExternal = await readFile(appFile, "utf8")
  await writeFile(appFile, beforeExternal.replace("VERSION = 1", "VERSION = 7"), "utf8")

  const staleEdit = await rctx.toolRegistry.execute(
    {
      id: "stale-e1",
      name: "edit",
      arguments: JSON.stringify({
        path: "src-app.ts",
        oldText: "const prefix = 'Hello'",
        newText: "const prefix = 'Hi'",
      }),
    },
    { cwd: ws },
  )
  assert.equal(staleEdit.isError, true)
  assert.ok(staleEdit.text.includes("modified externally"))
  assert.equal(approvalPrompts, 1, "stale edit must not prompt human approval")

  // Re-reading refreshes known file state
  const reread = await rctx.toolRegistry.execute(
    { id: "r-fresh", name: "read", arguments: JSON.stringify({ path: "src-app.ts" }) },
    { cwd: ws },
  )
  assert.equal(reread.isError, false)
  assert.ok(reread.text.includes("6 | export const VERSION = 7"))

  // 5. Multi-edit (edits[]): atomic rollback if one item fails, then clean multi-hunk Unified Diff
  const failedBatch = await rctx.toolRegistry.execute(
    {
      id: "batch-fail",
      name: "edit",
      arguments: JSON.stringify({
        path: "src-app.ts",
        edits: [
          { oldText: "const prefix = 'Hello'", newText: "const prefix = 'Hi'" },
          { oldText: "NON_EXISTENT_LINE", newText: "boom" },
        ],
      }),
    },
    { cwd: ws },
  )
  assert.equal(failedBatch.isError, true)
  assert.ok(failedBatch.text.includes("edits[1] found 0 matches"))
  assert.equal(approvalPrompts, 1, "unmatched batch edit must fail pre-approval")
  assert.ok(
    (await readFile(appFile, "utf8")).includes("const prefix = 'Hello'"),
    "failed batch edit must not partially mutate disk",
  )

  const goodBatch = await rctx.toolRegistry.execute(
    {
      id: "batch-ok",
      name: "edit",
      arguments: JSON.stringify({
        path: "src-app.ts",
        edits: [
          { oldText: "const prefix = 'Hello'", newText: "const prefix = 'Hi $&'" },
          { oldText: "export const VERSION = 7", newText: "export const VERSION = 8\nexport const READY = true" },
        ],
      }),
    },
    { cwd: ws },
  )
  assert.equal(goodBatch.isError, false)
  assert.equal(approvalPrompts, 2)
  assert.ok(goodBatch.text.includes("Edited src-app.ts (+3 -2)"))
  assert.ok(goodBatch.text.includes("-  const prefix = 'Hello'"))
  assert.ok(goodBatch.text.includes("+  const prefix = 'Hi $&'"))
  assert.ok(goodBatch.text.includes("+export const READY = true"))
  assert.ok(lastApprovalRequest?.previewDiff?.includes("Edited src-app.ts (+3 -2)"))

  // 5b. Distant multi-edit (>1000 lines apart) must emit two compact hunks via Myers diff, NOT a bogus full-span rewrite
  const largeFile = join(ws, "large-scene.html")
  const largeLines = Array.from({ length: 1500 }, (_, i) => `const line_${i + 1} = ${i + 1}`)
  await writeFile(largeFile, `${largeLines.join("\n")}\n`, "utf8")
  const readLarge = await rctx.toolRegistry.execute(
    { id: "r-large", name: "read", arguments: JSON.stringify({ path: "large-scene.html", offset: 1, limit: 10 }) },
    { cwd: ws },
  )
  assert.equal(readLarge.isError, false)

  const distantEdit = await rctx.toolRegistry.execute(
    {
      id: "distant-batch",
      name: "edit",
      arguments: JSON.stringify({
        path: "large-scene.html",
        edits: [
          {
            oldText: "const line_100 = 100",
            newText: "const line_100 = 1000\nconst line_100b = 1001",
          },
          {
            oldText: "const line_1300 = 1300",
            newText: "const line_1300 = 13000",
          },
        ],
      }),
    },
    { cwd: ws },
  )
  assert.equal(distantEdit.isError, false)
  assert.ok(
    distantEdit.text.includes("Edited large-scene.html (+3 -2)"),
    `expected compact +3 -2 diff, got:\n${distantEdit.text.slice(0, 400)}`,
  )
  assert.equal(
    (distantEdit.text.match(/^@@ /gm) ?? []).length,
    2,
    "distant multi-edit must produce two separate unified-diff hunks",
  )
  assert.ok(!distantEdit.text.includes("-const line_700 = 700"), "unchanged middle lines must not be marked removed")
  assert.ok(!distantEdit.text.includes("+const line_700 = 700"), "unchanged middle lines must not be marked added")
  assert.ok(lastApprovalRequest?.previewDiff?.includes("Edited large-scene.html (+3 -2)"))

  // 5c. buildUnifiedDiff edge cases (identical, pure add, pure delete, >MAX_MYERS_EDIT_DISTANCE fallback)
  const sameDiff = buildUnifiedDiff("a.txt", "x\ny\n", "x\ny\n")
  assert.equal(sameDiff.added, 0)
  assert.equal(sameDiff.removed, 0)
  assert.equal(sameDiff.diffText, "")

  const pureAdd = buildUnifiedDiff("new.txt", undefined, "a\nb\nc\n")
  assert.equal(pureAdd.added, 3)
  assert.equal(pureAdd.removed, 0)

  const pureDelete = buildUnifiedDiff("gone.txt", "a\nb\n", "")
  assert.equal(pureDelete.added, 0)
  assert.equal(pureDelete.removed, 2)

  const hugeOld = Array.from({ length: 1200 }, (_, i) => `old_${i}`).join("\n")
  const hugeNew = Array.from({ length: 1200 }, (_, i) => `new_${i}`).join("\n")
  const fallbackDiff = buildUnifiedDiff("huge.txt", hugeOld, hugeNew)
  assert.equal(fallbackDiff.added, 1200)
  assert.equal(fallbackDiff.removed, 1200)
  assert.ok(fallbackDiff.omittedLines > 0)

  // 6. /undo interaction: if the only read of a file happened in an undone turn, next turn cannot blind-edit it
  const undoTarget = join(ws, "undo-read.ts")
  await writeFile(undoTarget, "export const x = 10\n", "utf8")
  scripted.push(
    async () => ({
      role: "assistant",
      text: "",
      finishReason: "tool_calls",
      toolCalls: [{ id: "u-r1", name: "read", arguments: JSON.stringify({ path: "undo-read.ts" }) }],
    }),
    async () => ({ role: "assistant", text: "Read undo-read.ts.", finishReason: "stop" }),
  )
  await rctx.agent.run({ userText: "Read undo-read.ts" })
  const undone = await rctx.agent.undoLastTurn()
  assert.equal(undone.undone, true)

  const editAfterUndoneRead = await rctx.toolRegistry.execute(
    {
      id: "u-e1",
      name: "edit",
      arguments: JSON.stringify({
        path: "undo-read.ts",
        oldText: "x = 10",
        newText: "x = 20",
      }),
    },
    { cwd: ws },
  )
  assert.equal(editAfterUndoneRead.isError, true)
  assert.ok(
    editAfterUndoneRead.text.includes("before reading it"),
    "undone read must not leave stale edit permission behind",
  )

  // 7. TuiRenderer: default collapsed split-diff preview (left=remove, right=add) + Ctrl+E expand
  const colorTheme = createTuiTheme(true)
  const plainTheme = createTuiTheme(false)
  const uiState = new TuiState()
  let frame = ""
  const uiRenderer = new TuiRenderer((chunk) => { frame = chunk }, colorTheme, () => 34, () => 96)
  let plainFrame = ""
  const plainRenderer = new TuiRenderer((chunk) => { plainFrame = chunk }, plainTheme, () => 34, () => 96)

  // Build a 14-line file diff so collapsed view truncates at 8 lines and shows "Ctrl+E to expand"
  const longWriteRes = await rctx.toolRegistry.execute(
    {
      id: "long-w1",
      name: "write",
      arguments: JSON.stringify({
        path: "twelve-lines.ts",
        content: Array.from({ length: 14 }, (_, i) => `export const L_${i + 1} = ${i + 1}`).join("\n") + "\n",
      }),
    },
    { cwd: ws },
  )
  assert.equal(longWriteRes.isError, false)

  uiState.sync(
    [
      { role: "user", text: "Update src-app.ts and create twelve-lines.ts" },
      {
        role: "assistant",
        text: "Done.",
        toolCalls: [
          {
            id: "tc-diff-1",
            name: "edit",
            arguments: JSON.stringify({ path: "src-app.ts", oldText: "a", newText: "b" }),
          },
          {
            id: "tc-diff-long",
            name: "write",
            arguments: JSON.stringify({ path: "twelve-lines.ts", content: "..." }),
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "tc-diff-1",
        text: goodBatch.text,
        isError: false,
      },
      {
        role: "tool",
        toolCallId: "tc-diff-long",
        text: longWriteRes.text,
        isError: false,
      },
    ],
    [],
  )

  // WITHOUT toggling Ctrl+E (collapsed by default):
  uiRenderer.render(uiState)
  plainRenderer.render(uiState)
  assert.ok(!plainFrame.includes("user:"), "chat view should not render user: label")
  assert.ok(!plainFrame.includes("assistant:"), "chat view should not render assistant: label")
  assert.ok(plainFrame.includes("> Update src-app.ts and create twelve-lines.ts"), "user message should start with '> '")
  assert.ok(frame.includes("\x1b[38;2;242;216;139m> Update"), "user message should render in pale yellow without background bar")
  assert.ok(!frame.includes("\x1b[48;2;52;55;62m"), "user message must not render a background bar")
  assert.ok(plainFrame.includes("● tool: edit"), "tool header should use dot instead of '>'")
  assert.ok(frame.includes("\x1b[38;2;94;168;229mtool: edit\x1b[39m"), "tool header label should be sea blue")
  assert.ok(frame.includes("\x1b[38;2;102;180;126m●\x1b[39m"), "successful tool dot should be green")
  assert.ok(frame.includes("src-app.ts"), "collapsed tool header should show file path")
  assert.ok(frame.includes("\x1b[38;2;102;180;126m+3\x1b[39m"), "collapsed header should color +added in TrueColor green")
  assert.ok(frame.includes("\x1b[38;2;206;114;126m-2\x1b[39m"), "collapsed header should color -removed in TrueColor red")
  assert.ok(frame.includes("\x1b[48;2;54;43;44m"), "removed diff row should use DSH #362b2c background")
  assert.ok(frame.includes("\x1b[48;2;43;53;44m"), "added diff row should use DSH #2b352c background")
  assert.ok(frame.includes("\x1b[38;2;206;114;126mello"), "changed removed token should highlight in dusty rose")
  assert.ok(frame.includes("\x1b[38;2;102;180;126mi $&"), "changed added token should highlight in sage green")
  assert.ok(frame.includes("\x1b[38;2;199;207;215m  const prefix = 'H"), "unchanged intraline prefix should stay neutral silver")
  assert.ok(!plainFrame.includes("--- a/"), "inline diff should hide raw git --- header noise")
  assert.ok(!plainFrame.includes("@@ -"), "inline diff should hide raw @@ hunk header noise")
  assert.ok(plainFrame.includes("2 -   const prefix = 'Hello'"), "inline diff should show numbered removed line by default")
  assert.ok(plainFrame.includes("2 +   const prefix = 'Hi $&'"), "inline diff should show numbered added line by default")
  assert.ok(plainFrame.includes("1 │ export function greet(name: string) {"), "inline diff should show numbered context line")
  assert.ok(plainFrame.includes("Ctrl+E to expand"), "collapsed long diff should show Ctrl+E expand hint")
  assert.ok(!plainFrame.includes("L_14 = 14"), "collapsed long diff should hide lines beyond preview limit")

  // Toggling Ctrl+E on both tools expands all lines and clears the truncation hints
  uiState.toggleTool("tc-diff-1")
  uiState.toggleTool("tc-diff-long")
  plainRenderer.render(uiState)
  assert.ok(plainFrame.includes("14 + export const L_14 = 14"), "expanded diff must show full numbered file diff")
  assert.ok(!plainFrame.includes("Ctrl+E to expand"), "expanded diff should no longer show expand hint")

  // Approval popup also renders side-by-side previewDiff instead of raw JSON
  uiState.setApproval({
    callId: "ap-1",
    toolName: "edit",
    reason: "This tool changes a file and needs your approval.",
    arguments: JSON.stringify({ path: "src-app.ts", oldText: "raw_json_hidden", newText: "b" }),
    previewDiff: goodBatch.text,
  })
  uiRenderer.render(uiState)
  assert.ok(!frame.includes("raw_json_hidden"), "approval popup should show previewDiff rather than raw JSON")
  assert.ok(frame.includes("export const READY = true"))

  // Verify tool dot colors for running (white) and error (red)
  const dotState = new TuiState()
  dotState.begin("Test dot states")
  dotState.sync(
    [
      { role: "user", text: "Test dot states" },
      {
        role: "assistant",
        text: "",
        toolCalls: [
          { id: "tc-run", name: "bash", arguments: JSON.stringify({ command: "echo 1", description: "run" }) },
          { id: "tc-err", name: "read", arguments: JSON.stringify({ path: "missing.ts" }) },
        ],
      },
      { role: "tool", toolCallId: "tc-err", text: "ENOENT", isError: true },
    ],
    [{ seq: 1, time: Date.now(), type: "tool/call", data: { id: "tc-run", name: "bash", arguments: "{}" } }],
  )
  let dotFrame = ""
  const dotRenderer = new TuiRenderer((chunk) => { dotFrame = chunk }, colorTheme, () => 24, () => 90)
  dotRenderer.render(dotState)
  assert.ok(dotFrame.includes("\x1b[38;2;235;238;242m●\x1b[39m"), "running tool dot should be white")
  assert.ok(dotFrame.includes("\x1b[38;2;206;114;126m●\x1b[39m"), "failed tool dot should be red")

  // 8. Multimodal image read: PNG returns image attachment, non-image binary still rejected,
  //    OpenAI-compatible request serializes multipart image_url, token meter prices image,
  //    and Observation Masking strips image bytes when pruned.
  const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  await writeFile(join(ws, "render.png"), Buffer.from(pngBase64, "base64"))
  await writeFile(join(ws, "opaque.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]))

  const imgRead = await rctx.toolRegistry.execute(
    { id: "r-img", name: "read", arguments: JSON.stringify({ path: "render.png" }) },
    { cwd: ws },
  )
  assert.equal(imgRead.isError, false, `PNG read should succeed, got: ${imgRead.text}`)
  assert.ok(imgRead.text.includes("render.png") && imgRead.text.includes("image/png"))
  assert.equal(imgRead.images?.length, 1, "PNG read must attach 1 image")
  assert.equal(imgRead.images?.[0]?.mimeType, "image/png")
  assert.equal(imgRead.images?.[0]?.data, pngBase64)

  const binRead = await rctx.toolRegistry.execute(
    { id: "r-bin", name: "read", arguments: JSON.stringify({ path: "opaque.bin" }) },
    { cwd: ws },
  )
  assert.equal(binRead.isError, true)
  assert.ok(binRead.text.includes("Cannot read binary file as text"))

  const toolMsgWithImage = {
    role: "tool" as const,
    toolCallId: "r-img",
    text: imgRead.text,
    isError: false,
    images: imgRead.images,
  }
  const reqPayload = createOpenAICompatibleRequest("deepseek-flash", [
    { role: "user", text: "Inspect render.png" },
    {
      role: "assistant",
      text: "",
      toolCalls: [{ id: "r-img", name: "read", arguments: JSON.stringify({ path: "render.png" }) }],
    },
    toolMsgWithImage,
  ], [])
  const serializedTool = reqPayload.messages.at(-1) as { role: string; content: unknown }
  assert.equal(serializedTool.role, "tool")
  assert.ok(Array.isArray(serializedTool.content), "tool message with images must serialize as multipart array")
  const imgPart = (serializedTool.content as Array<{ type?: string; image_url?: { url?: string } }>).find(
    (part) => part.type === "image_url",
  )
  assert.equal(imgPart?.image_url?.url, `data:image/png;base64,${pngBase64}`)

  const meter = createTokenMeter()
  const imgTokens = meter.estimate(toolMsgWithImage)
  const textOnlyTokens = meter.estimate({ role: "tool", toolCallId: "r-img", text: imgRead.text, isError: false })
  assert.ok(imgTokens - textOnlyTokens >= 1000, `expected image attachment token cost >= 1000, got ${imgTokens - textOnlyTokens}`)

  const prunedMsgs = applyToolOutputPruning(
    [
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "r-img", name: "read", arguments: JSON.stringify({ path: "render.png" }) }],
      },
      toolMsgWithImage,
    ],
    new Set(["r-img"]),
  )
  const prunedImgMsg = prunedMsgs[1]
  assert.ok(prunedImgMsg?.role === "tool" && !prunedImgMsg.images?.length, "pruning must strip image attachment bytes")

  // End-to-end agent turn: read("render.png") persists images in session and delivers them to next LLM step
  let observedToolImages = 0
  const imgCtx = new Context()
  await imgCtx.plugin(WorkspaceRegistry)
  await imgCtx.plugin(llmPlugin)
  let imgStep = 0
  imgCtx.llm.registerAdapter("img-e2e", {
    model: "img-model",
    async call(messages): Promise<AssistantReply> {
      imgStep += 1
      if (imgStep === 1) {
        return {
          role: "assistant",
          text: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "e2e-img-1", name: "read", arguments: JSON.stringify({ path: "render.png" }) }],
        }
      }
      const toolMsg = messages.find((m) => m.role === "tool" && m.toolCallId === "e2e-img-1")
      if (toolMsg?.role === "tool") observedToolImages = toolMsg.images?.length ?? 0
      return { role: "assistant", text: "Saw a red pixel.", finishReason: "stop" }
    },
  })
  const imgRuntime = await installAgentRuntime(imgCtx, { provider: "img-e2e" })
  const imgSession = imgRuntime.context.sessions.create({ cwd: ws, name: "Image E2E" })
  imgRuntime.context.sessions.select(imgSession.sessionId)
  const imgTurn = await imgRuntime.context.agent.run({ userText: "Inspect render.png" })
  assert.equal(imgTurn.reason.kind, "completed")
  assert.equal(observedToolImages, 1, "agent loop must deliver image attachment from read tool to next LLM step")
  await imgRuntime.dispose()
  await imgCtx.fiber.dispose()

  await runtime.dispose()
  await ctx.fiber.dispose()
} finally {
  await rm(ws, { recursive: true, force: true })
}
