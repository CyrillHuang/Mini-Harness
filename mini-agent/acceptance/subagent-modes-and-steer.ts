import "./isolated-home.js"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { WorkspaceRegistry } from "../core/workspace.js"
import { llmPlugin } from "../llm/service.js"
import { PROVIDER_SPECS, REASONING_EFFORTS } from "../llm/providers.js"
import { SubagentService } from "../subagents/service.js"
import { TuiRenderer } from "../tui/renderer.js"
import { TuiState } from "../tui/state.js"
import { createTuiTheme } from "../tui/theme.js"
import type { AssistantReply, Message, ToolSchema } from "../types.js"

const ws = await mkdtemp(join(tmpdir(), "mini-agent-r2-"))
try {
  await writeFile(join(ws, "a.txt"), "alpha content\n", "utf8")
  await writeFile(join(ws, "b.txt"), "beta content\n", "utf8")
  await writeFile(join(ws, "c.txt"), "gamma content\n", "utf8")

  // 1. Subagent explore (read-only + parallel fan-out) vs worker (full tools + exclusive serial)
  {
    const ctx = new Context()
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(llmPlugin)
    await ctx.plugin(SubagentService)

    let activeExploreCount = 0
    let maxConcurrentExplore = 0
    let exploreBarrierHit = 0
    let releaseExploreBarrier!: () => void
    const exploreBarrier = new Promise<void>((resolve) => {
      releaseExploreBarrier = resolve
    })

    let activeWorkerCount = 0
    let maxConcurrentWorkers = 0
    const seenExploreToolNames: string[][] = []
    const seenWorkerToolNames: string[][] = []
    let exploreWriteAttemptResult = ""

    let parentStep = 0
    ctx.llm.registerAdapter("r2-subagent-mock", {
      model: "mock",
      contextWindow: 32768,
      async call(messages: Message[], tools: ToolSchema[]): Promise<AssistantReply> {
        const toolNames = tools.map((t) => t.function.name).sort()
        const firstUser = messages.find((m) => m.role === "user")?.text ?? ""

        // Explore child agents
        if (firstUser.startsWith("Explore:")) {
          seenExploreToolNames.push(toolNames)
          // First explore child also tries to call forbidden `write` to prove physical isolation
          if (firstUser === "Explore:A" && messages.length === 1) {
            return {
              role: "assistant",
              text: "",
              toolCalls: [{
                id: "illegal-write",
                name: "write",
                arguments: JSON.stringify({ path: "hacked.txt", content: "nope" }),
              }],
            }
          }
          if (firstUser === "Explore:A" && messages.at(-1)?.role === "tool") {
            exploreWriteAttemptResult = messages.at(-1)?.text ?? ""
          }

          activeExploreCount += 1
          maxConcurrentExplore = Math.max(maxConcurrentExplore, activeExploreCount)
          exploreBarrierHit += 1
          if (exploreBarrierHit === 3) {
            releaseExploreBarrier()
          }
          // Wait until all 3 explore subagents are concurrently in flight (or timeout if serialized!)
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("explore subagents did not run in parallel")), 2000)
          })
          try {
            await Promise.race([exploreBarrier, timeout])
          } finally {
            if (timer) clearTimeout(timer)
            activeExploreCount -= 1
          }
          return { role: "assistant", text: `Done ${firstUser}` }
        }

        // Worker child agents
        if (firstUser.startsWith("Worker:")) {
          seenWorkerToolNames.push(toolNames)
          activeWorkerCount += 1
          maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkerCount)
          await new Promise((r) => setTimeout(r, 25))
          activeWorkerCount -= 1
          return { role: "assistant", text: `Done ${firstUser}` }
        }

        // Parent agent steps
        parentStep += 1
        if (parentStep === 1) {
          return {
            role: "assistant",
            text: "",
            toolCalls: [
              { id: "exp-1", name: "delegate", arguments: JSON.stringify({ name: "ModA", mode: "explore", prompt: "Explore:A" }) },
              { id: "exp-2", name: "delegate", arguments: JSON.stringify({ name: "ModB", mode: "explore", prompt: "Explore:B" }) },
              { id: "exp-3", name: "delegate", arguments: JSON.stringify({ name: "ModC", mode: "explore", prompt: "Explore:C" }) },
            ],
          }
        }
        if (parentStep === 2) {
          return {
            role: "assistant",
            text: "",
            toolCalls: [
              { id: "wrk-1", name: "delegate", arguments: JSON.stringify({ name: "Fix1", mode: "worker", prompt: "Worker:1" }) },
              { id: "wrk-2", name: "delegate", arguments: JSON.stringify({ name: "Fix2", prompt: "Worker:2" }) },
            ],
          }
        }
        return { role: "assistant", text: "All explore and worker subagents finished." }
      },
    })

    const runtime = await installAgentRuntime(ctx, { provider: "r2-subagent-mock" })
    const rctx = runtime.context
    const session = rctx.sessions.create({ cwd: ws, name: "subagent-modes" })
    rctx.sessions.select(session.sessionId)

    const runResult = await rctx.agent.run({ userText: "Inspect then fix" })
    assert.equal(runResult.reason.kind, "completed")
    assert.equal(maxConcurrentExplore, 3, "3 explore subagents must execute concurrently")
    assert.equal(maxConcurrentWorkers, 1, "worker subagents must execute serially (exclusive)")

    // Physical read-only enforcement on explore subagents
    assert.ok(seenExploreToolNames.length >= 3)
    for (const names of seenExploreToolNames) {
      assert.deepEqual(names, ["glob", "grep", "list", "read"], "explore subagent must ONLY mount read-only tools")
    }
    assert.ok(
      exploreWriteAttemptResult.includes("Unknown tool: write"),
      `forbidden write inside explore subagent must fail structurally, got: ${exploreWriteAttemptResult}`,
    )

    // Worker subagents still get full toolset (without recursive delegate at depth=1)
    assert.equal(seenWorkerToolNames.length, 2)
    for (const names of seenWorkerToolNames) {
      assert.ok(names.includes("write") && names.includes("edit") && names.includes("bash"))
      assert.ok(!names.includes("delegate"))
    }

    // TUI badge renders [explore] cleanly
    const uiState = new TuiState()
    uiState.syncHistory(session.history(), session.entries())
    let frame = ""
    const renderer = new TuiRenderer((c) => { frame = c }, createTuiTheme(false), () => 30, () => 90)
    renderer.render(uiState)
    assert.ok(frame.includes("● subagent [explore]: ModA"), "TUI should display [explore] mode badge")
    assert.ok(frame.includes("● subagent: Fix1"), "worker subagent should preserve standard label")

    await ctx.subagents.close()
    await runtime.dispose()
    await ctx.fiber.dispose()
  }

  // 2. Mid-turn steer: injects at next-step boundary, emits agent/steer-applied, and discards cleanly on abort
  {
    const ctx = new Context()
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(llmPlugin)
    await ctx.plugin(SubagentService)

    let toolStarted!: () => void
    let releaseTool!: () => void
    let toolStartedPromise = new Promise<void>((r) => { toolStarted = r })
    let toolGate = new Promise<void>((r) => { releaseTool = r })

    let llmCalls = 0
    let step2Messages: Message[] = []
    let turn3Messages: Message[] = []

    ctx.llm.registerAdapter("r2-steer-mock", {
      model: "mock",
      contextWindow: 32768,
      async call(messages: Message[]): Promise<AssistantReply> {
        llmCalls += 1
        // Turn 1: Step 1 triggers blocking tool -> user steers mid-tool -> Step 2 receives steer!
        if (llmCalls === 1) {
          return {
            role: "assistant",
            text: "",
            toolCalls: [{ id: "pause-1", name: "slow_probe", arguments: "{}" }],
          }
        }
        if (llmCalls === 2) {
          step2Messages = [...messages]
          return { role: "assistant", text: "Switched to node:test as steered." }
        }
        // Turn 2: Step 1 triggers blocking tool -> user steers then aborts with Ctrl+C
        if (llmCalls === 3) {
          return {
            role: "assistant",
            text: "",
            toolCalls: [{ id: "pause-2", name: "slow_probe", arguments: "{}" }],
          }
        }
        // Turn 3: Fresh prompt must NOT receive aborted Turn 2's stale steer
        turn3Messages = [...messages]
        return { role: "assistant", text: "Clean Turn 3 answer." }
      },
    })

    const runtime = await installAgentRuntime(ctx, { provider: "r2-steer-mock" })
    const rctx = runtime.context
    rctx.toolRegistry.register({
      schema: {
        type: "function",
        function: {
          name: "slow_probe",
          description: "Test blocking tool",
          parameters: { type: "object", properties: {} },
        },
      },
      async execute() {
        toolStarted()
        await toolGate
        return "probe done"
      },
    })

    const session = rctx.sessions.create({ cwd: ws, name: "mid-turn-steer" })
    rctx.sessions.select(session.sessionId)

    const appliedSteers: string[] = []
    rctx.on("agent/steer-applied", ({ texts }) => {
      appliedSteers.push(...texts)
    })

    // Turn 1: Steer mid-turn while slow_probe is running
    const turn1Promise = rctx.agent.run({ userText: "Add unit tests" })
    await toolStartedPromise
    rctx.agent.steer("Use node:test instead of vitest")
    releaseTool()
    const turn1 = await turn1Promise
    assert.equal(turn1.reason.kind, "completed")
    assert.equal(turn1.finalText, "Switched to node:test as steered.")
    assert.deepEqual(appliedSteers, ["Use node:test instead of vitest"])
    assert.ok(
      step2Messages.some((m) => m.role === "user" && m.text === "Use node:test instead of vitest"),
      "Step 2 LLM call must include steered instruction",
    )

    // Turn 2: Steer mid-turn then cancel -> stale steer must be discarded and never leak into Turn 3
    toolStartedPromise = new Promise<void>((r) => { toolStarted = r })
    toolGate = new Promise<void>((r) => { releaseTool = r })
    const turn2Promise = rctx.agent.run({ userText: "Second task" })
    await toolStartedPromise
    rctx.agent.steer("stale aborted steer")
    rctx.agent.cancel("user stopped")
    releaseTool()
    const turn2 = await turn2Promise
    assert.equal(turn2.reason.kind, "aborted")

    const turn3 = await rctx.agent.run({ userText: "Fresh Turn 3" })
    assert.equal(turn3.reason.kind, "completed")
    assert.ok(
      !turn3Messages.some((m) => m.text.includes("stale aborted steer")),
      "aborted steer must not leak into subsequent turn",
    )

    // TUI state & renderer queued steer display + consumption + abort restoration
    const steerUi = new TuiState()
    steerUi.begin("Running task")
    steerUi.enqueueSteer("Keep diffs small")
    let steerFrame = ""
    const steerRenderer = new TuiRenderer((c) => { steerFrame = c }, createTuiTheme(false), () => 20, () => 90)
    steerRenderer.render(steerUi)
    assert.ok(steerFrame.includes("↳ Queued steer (next step): Keep diffs small"), "queued steer badge should render")
    assert.ok(steerFrame.includes("Type to steer next step"), "running composer should show steer placeholder")

    steerUi.consumeSteers(["Keep diffs small"])
    steerRenderer.render(steerUi)
    assert.ok(!steerFrame.includes("Queued steer"), "consumed steer badge should clear")

    steerUi.enqueueSteer("unsent correction")
    assert.deepEqual(steerUi.drainQueuedSteers(), ["unsent correction"])
    assert.deepEqual(steerUi.queuedSteers, [])

    await ctx.subagents.close()
    await runtime.dispose()
    await ctx.fiber.dispose()
  }

  // =========================================================================
  // Part 3: DeepSeek 128K window, subagent medium effort / 32 maxSteps,
  //         maxSteps tool-free wrap-up, and Observation Masking (tool pruning)
  // =========================================================================
  {
    assert.equal(PROVIDER_SPECS.deepseek.defaultContextWindow, 131072, "DeepSeek default context window must be 128K")
    assert.ok(REASONING_EFFORTS.includes("medium"), "REASONING_EFFORTS must include medium")
    assert.deepEqual(PROVIDER_SPECS.deepseek.extraBody("medium"), {
      thinking: { type: "enabled" },
      reasoning_effort: "medium",
    })
    assert.deepEqual(PROVIDER_SPECS.qwen.extraBody("medium"), {
      enable_thinking: true,
      thinking_budget: 4096,
    })

    // 3a. Subagent defaults: effort="medium", maxSteps=32
    const ctx = new Context()
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(llmPlugin)
    await ctx.plugin(SubagentService, { maxDepth: 1 })

    const capturedEfforts: Array<string | undefined> = []
    let capturedChildMaxSteps: number | undefined
    ctx.llm.registerAdapter("subagent-defaults-test", {
      model: "mock-model",
      async call(_messages, _tools, _signal, _system, callOptions): Promise<AssistantReply> {
        capturedEfforts.push(callOptions?.effort)
        return { role: "assistant", text: "Subagent done.", finishReason: "stop" }
      },
    })

    const runtime = await installAgentRuntime(ctx, { provider: "subagent-defaults-test" })
    const rctx = runtime.context
    const session = rctx.sessions.create({ cwd: ws, name: "Subagent Defaults" })
    rctx.sessions.select(session.sessionId)

    const run = await ctx.subagents.start(rctx, {
      prompt: "Quick check",
      mode: "explore",
      setup(child) {
        capturedChildMaxSteps = child.agent.options.maxSteps
      },
    })
    const subRes = await run.result
    assert.equal(subRes.stopReason, "completed")
    assert.equal(capturedChildMaxSteps, 32, "subagent maxSteps must default to 32")
    assert.deepEqual(capturedEfforts, ["medium"], "subagent must pass effort=medium to LLM adapter")

    await ctx.subagents.close()
    await runtime.dispose()
    await ctx.fiber.dispose()
  }

  {
    // 3b. maxSteps wrap-up: keeps system & tools unchanged for prefix cache, passes toolChoice="none",
    //     and appends an ephemeral trailing user wrap-up prompt (never persisted to Session)
    const ctx = new Context()
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(llmPlugin)

    let callIndex = 0
    let normalToolsCount = -1
    let normalSystemPrompt = ""
    let wrapUpToolsCount = -1
    let wrapUpSystemPrompt = ""
    let wrapUpToolChoice: string | undefined
    let wrapUpTrailingMessage: Message | undefined
    ctx.llm.registerAdapter("wrapup-test", {
      model: "mock-model",
      async call(messages, tools, _signal, system, callOptions): Promise<AssistantReply> {
        callIndex += 1
        if (callIndex <= 2) {
          assert.ok(tools.length > 0, `step ${callIndex} should have tools available`)
          assert.equal(callOptions?.toolChoice, undefined)
          normalToolsCount = tools.length
          normalSystemPrompt = system ?? ""
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: `w-call-${callIndex}`, name: "list", arguments: JSON.stringify({ path: "." }) }],
          }
        }
        wrapUpToolsCount = tools.length
        wrapUpSystemPrompt = system ?? ""
        wrapUpToolChoice = callOptions?.toolChoice
        wrapUpTrailingMessage = messages.at(-1)
        return {
          role: "assistant",
          text: "Synthesized wrap-up answer from collected facts.",
          finishReason: "stop",
        }
      },
    })

    const runtime = await installAgentRuntime(ctx, { provider: "wrapup-test", maxSteps: 2 })
    const rctx = runtime.context
    const session = rctx.sessions.create({ cwd: ws, name: "Wrapup Test" })
    rctx.sessions.select(session.sessionId)

    const result = await rctx.agent.run({ userText: "Inspect workspace" })
    assert.equal(result.reason.kind, "completed", "hitting maxSteps must complete via wrap-up")
    assert.equal(
      result.reason.kind === "completed" ? result.reason.stepBudgetReached : undefined,
      true,
      "wrap-up completion must explicitly flag stepBudgetReached",
    )
    assert.equal(wrapUpToolsCount, normalToolsCount, "wrap-up step must preserve tools array for prefix cache")
    assert.equal(wrapUpSystemPrompt, normalSystemPrompt, "wrap-up step must keep system prompt unchanged")
    assert.equal(wrapUpToolChoice, "none", "wrap-up step must pass toolChoice='none'")
    assert.equal(wrapUpTrailingMessage?.role, "user", "wrap-up instruction must be appended as trailing user message")
    assert.ok(
      wrapUpTrailingMessage?.text.includes("[Step budget reached]"),
      "trailing user message must instruct model to synthesize",
    )
    assert.ok(
      !session.entries().some(
        (entry) => entry.type === "user/message" && entry.data.text.includes("[Step budget reached]"),
      ),
      "ephemeral wrap-up prompt must not be persisted into session entries",
    )
    assert.ok(
      !session.messages().some((m) => m.text.includes("[Step budget reached]")),
      "ephemeral wrap-up prompt must not appear in session surface messages",
    )
    assert.equal(result.finalText, "Synthesized wrap-up answer from collected facts.")

    await runtime.dispose()
    await ctx.fiber.dispose()
  }

  {
    // 3d. Delegate success semantics: harmless explore ENOENT -> success=true (tool_errors kept),
    //     while step_budget_reached -> success=false + step_budget_reached=true + preserved text
    const ctx = new Context()
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(llmPlugin)
    await ctx.plugin(SubagentService, { maxDepth: 1 })

    let childCall = 0
    ctx.llm.registerAdapter("delegate-semantics-test", {
      model: "mock-model",
      async call(_messages, _tools, _signal, _system, callOptions): Promise<AssistantReply> {
        childCall += 1
        // First delegate: 1 ENOENT read then clean summary
        if (childCall === 1) {
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: "probe-enoent", name: "read", arguments: JSON.stringify({ path: "does-not-exist.md" }) }],
          }
        }
        if (childCall === 2) {
          return { role: "assistant", text: "Explored repo cleanly despite missing file.", finishReason: "stop" }
        }
        // Second delegate (maxSteps=2): loops until toolChoice="none" wrap-up
        if (callOptions?.toolChoice !== "none") {
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: `loop-${childCall}`, name: "list", arguments: JSON.stringify({ path: "." }) }],
          }
        }
        return { role: "assistant", text: "Partial findings before step limit.", finishReason: "stop" }
      },
    })

    const runtime = await installAgentRuntime(ctx, { provider: "delegate-semantics-test", maxSteps: 2 })
    const rctx = runtime.context
    const session = rctx.sessions.create({ cwd: ws, name: "Delegate Semantics" })
    rctx.sessions.select(session.sessionId)

    const enoentRes = await rctx.toolRegistry.execute(
      {
        id: "del-enoent",
        name: "delegate",
        arguments: JSON.stringify({ mode: "explore", name: "probe", prompt: "Inspect missing doc and summarize" }),
      },
      { cwd: ws },
    )
    const enoentPayload = JSON.parse(enoentRes.text) as {
      success: boolean
      stop_reason: string
      step_budget_reached?: boolean
      tool_errors: Array<{ text: string }>
      text: string
    }
    assert.equal(enoentPayload.stop_reason, "completed")
    assert.equal(enoentPayload.success, true, "harmless ENOENT during explore must not mark delegate failed")
    assert.equal(enoentPayload.step_budget_reached, undefined)
    assert.equal(enoentPayload.tool_errors.length, 1, "intermediate tool_errors should remain visible for diagnostics")
    assert.ok(enoentPayload.text.includes("Explored repo cleanly"))

    const truncatedRes = await rctx.toolRegistry.execute(
      {
        id: "del-trunc",
        name: "delegate",
        arguments: JSON.stringify({ mode: "explore", name: "trunc", prompt: "Deep scan" }),
      },
      { cwd: ws },
    )
    const truncPayload = JSON.parse(truncatedRes.text) as {
      success: boolean
      stop_reason: string
      step_budget_reached?: boolean
      text: string
    }
    assert.equal(truncPayload.stop_reason, "completed")
    assert.equal(truncPayload.step_budget_reached, true, "wrap-up truncation must be reported honestly")
    assert.equal(truncPayload.success, false, "step-budget truncation must not masquerade as full success")
    assert.equal(truncPayload.text, "Partial findings before step limit.")

    await ctx.subagents.close()
    await runtime.dispose()
    await ctx.fiber.dispose()
  }

  {
    // 3c. Observation Masking (tool output pruning) fires before full LLM compaction,
    //     preserves Layer 1/3 full text, preserves errors & recent tail, and stays prefix-stable
    const big1 = Array.from({ length: 120 }, (_, i) => `export const file1_line_${i} = "${"x".repeat(40)}"`).join("\n") + "\n"
    const big2 = Array.from({ length: 120 }, (_, i) => `export const file2_line_${i} = "${"y".repeat(40)}"`).join("\n") + "\n"
    await writeFile(join(ws, "big1.ts"), big1, "utf8")
    await writeFile(join(ws, "big2.ts"), big2, "utf8")

    const ctx = new Context()
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(llmPlugin)

    let stepNum = 0
    const seenRequests: Message[][] = []
    ctx.llm.registerAdapter("prune-test", {
      model: "mock-model",
      contextWindow: 7000,
      async call(messages): Promise<AssistantReply> {
        stepNum += 1
        seenRequests.push(messages.map((m) => ({ ...m })))
        if (stepNum === 1) {
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [
              { id: "p-read-1", name: "read", arguments: JSON.stringify({ path: "big1.ts" }) },
              { id: "p-err-1", name: "read", arguments: JSON.stringify({ path: "missing-file.ts" }) },
            ],
          }
        }
        if (stepNum === 2) {
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [
              { id: "p-read-2", name: "read", arguments: JSON.stringify({ path: "big2.ts" }) },
            ],
          }
        }
        if (stepNum === 3) {
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [
              { id: "p-list-3", name: "list", arguments: JSON.stringify({ path: "." }) },
            ],
          }
        }
        return { role: "assistant", text: "Pruned run finished.", finishReason: "stop" }
      },
    })

    const runtime = await installAgentRuntime(ctx, {
      provider: "prune-test",
      compaction: {
        enabled: true,
        contextWindow: 7000,
        thresholdRatio: 0.75,
        retainRatio: 0.35,
      },
    })
    const rctx = runtime.context
    const session = rctx.sessions.create({ cwd: ws, name: "Prune Test" })
    rctx.sessions.select(session.sessionId)

    const result = await rctx.agent.run({ userText: "Inspect big1 and big2" })
    assert.equal(result.reason.kind, "completed")

    const compactionEvents = session.entries().filter((e) => e.type === "compaction/start")
    assert.equal(compactionEvents.length, 0, "Observation Masking should relieve pressure without full LLM compaction")

    const req3 = seenRequests[2]!
    const prunedBig1 = req3.find((m) => m.role === "tool" && m.toolCallId === "p-read-1")
    const errRead = req3.find((m) => m.role === "tool" && m.toolCallId === "p-err-1")
    const recentBig2 = req3.find((m) => m.role === "tool" && m.toolCallId === "p-read-2")
    assert.ok(prunedBig1 && prunedBig1.role === "tool")
    assert.ok(prunedBig1.text.startsWith("[Pruned output of read(big1.ts):"), `expected pruned stub, got: ${prunedBig1.text.slice(0, 120)}`)
    assert.ok(prunedBig1.text.includes("Avoid re-reading"), "read stub should advise against re-reading")
    assert.ok(errRead && errRead.role === "tool" && !errRead.text.startsWith("[Pruned"), "error tool outputs must never be pruned")
    assert.ok(recentBig2 && recentBig2.role === "tool" && recentBig2.text.includes("file2_line_0"), "recent tail tool output must remain intact")

    // Prefix stability: step 4 keeps the exact same pruned placeholder for p-read-1
    const req4 = seenRequests[3]!
    const prunedBig1Again = req4.find((m) => m.role === "tool" && m.toolCallId === "p-read-1")
    assert.equal(prunedBig1Again?.role === "tool" ? prunedBig1Again.text : "", prunedBig1.text)

    // Layer 1 & Layer 3 preserve full original tool output for UI expand
    const layer3Big1 = session.history().find(
      (item) => item.kind === "message" && item.message.role === "tool" && item.message.toolCallId === "p-read-1",
    )
    assert.ok(
      layer3Big1?.kind === "message" && layer3Big1.message.role === "tool" && layer3Big1.message.text.includes("file1_line_119"),
      "Layer 3 history must preserve full unpruned tool output",
    )

    await runtime.dispose()
    await ctx.fiber.dispose()
  }

  // 7. Pruning headroom guard: when Phase-1 pruning drops below threshold (< 4500)
  //    but leaves < 15% window headroom (> 3600), skip marginal prefix-busting pruning
  //    and fall straight through to Phase-2 compaction.
  {
    const med = Array.from({ length: 40 }, (_, i) => `export const med_${i} = "${"m".repeat(38)}"`).join("\n") + "\n"
    const tail = Array.from({ length: 145 }, (_, i) => `export const tail_${i} = "${"t".repeat(42)}"`).join("\n") + "\n"
    await writeFile(join(ws, "medium.ts"), med, "utf8")
    await writeFile(join(ws, "tail.ts"), tail, "utf8")
    const ctx = new Context()
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(llmPlugin)

    let summaryCalls = 0
    let stepNum = 0
    ctx.llm.registerAdapter("prune-headroom-test", {
      model: "prune-headroom-model",
      contextWindow: 6000,
      async call(_messages, tools, _signal, system): Promise<AssistantReply> {
        if (tools.length === 0 && system?.includes("summarize conversation history")) {
          summaryCalls += 1
          return { role: "assistant", text: "compacted summary instead of marginal prune", finishReason: "stop" }
        }
        stepNum += 1
        if (stepNum === 1) {
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: "h-read-1", name: "read", arguments: JSON.stringify({ path: "medium.ts" }) }],
          }
        }
        if (stepNum === 2) {
          return {
            role: "assistant",
            text: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: "h-read-2", name: "read", arguments: JSON.stringify({ path: "tail.ts" }) }],
          }
        }
        return { role: "assistant", text: "Headroom guard finished.", finishReason: "stop" }
      },
    })

    const runtime = await installAgentRuntime(ctx, {
      provider: "prune-headroom-test",
      compaction: {
        enabled: true,
        contextWindow: 6000,
        thresholdRatio: 0.75, // threshold = 4500, pruneTarget = 4500 - 900 = 3600
        retainRatio: 0.4,
      },
    })
    const rctx = runtime.context
    const session = rctx.sessions.create({ cwd: ws, name: "Prune Headroom Guard" })
    rctx.sessions.select(session.sessionId)

    const res = await rctx.agent.run({ userText: "Read medium then tail" })
    assert.equal(res.reason.kind, "completed")
    assert.equal(summaryCalls, 1, "marginal pruning savings (<15% window headroom) must fall through to Phase-2 compaction")

    await runtime.dispose()
    await ctx.fiber.dispose()
  }
} finally {
  await rm(ws, { recursive: true, force: true })
}

console.log("subagent modes and mid-turn steer acceptance passed")
