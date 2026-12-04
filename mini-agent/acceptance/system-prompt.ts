import "./isolated-home.js"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { llmPlugin } from "../llm/service.js"
import { DEFAULT_PREAMBLE, syncSystemPromptSections } from "../prompt/system-prompt.js"
import { agentStateDir } from "../session/storage-path.js"
import { createTokenMeter } from "../session/token-meter.js"
import { SubagentService } from "../subagents/service.js"
import type { AssistantReply } from "../types.js"

const wsDirA = await mkdtemp(join(tmpdir(), "mini-agent-sysprompt-a-"))
const wsDirB = await mkdtemp(join(tmpdir(), "mini-agent-sysprompt-b-"))

try {
  const ctx = new Context()
  await ctx.plugin(llmPlugin)

  const seenSystems: string[] = []
  ctx.llm.registerAdapter("sp-test", {
    model: "sp-model",
    async call(_messages, _tools, _signal, system): Promise<AssistantReply> {
      seenSystems.push(system ?? "")
      return { role: "assistant", text: "ok", finishReason: "stop" }
    },
  })

  await ctx.plugin(SubagentService)
  const runtime = await installAgentRuntime(ctx, { provider: "sp-test" })
  const rctx = runtime.context

  // 1. Default assembled system prompt: concise (< 1000 tokens), Mini-Harness identity, dynamic guidelines
  const sA = rctx.sessions.create({ cwd: wsDirA, name: "prompt-a" })
  rctx.sessions.select(sA.sessionId)
  await syncSystemPromptSections(rctx)

  const assembled = rctx.prompt.assemble()
  assert.ok(assembled.system.includes(DEFAULT_PREAMBLE), "should include default Mini-Harness preamble")
  assert.ok(assembled.system.includes("Guidelines:\n"), "should compile dynamic Guidelines block")
  assert.ok(assembled.system.includes("- Use read to examine files"), "basic tools should contribute guidelines")
  assert.ok(assembled.system.includes("- Use delegate for focused"), "delegate tool should contribute guideline when enabled")
  assert.ok(assembled.system.includes(`Current working directory: ${wsDirA}`), "should append current working directory")
  assert.match(assembled.system, /Current date: \d{4}-\d{2}-\d{2}/, "should append current local date")

  const meter = createTokenMeter()
  const approxTokens = meter.measure([], {
    provider: "",
    model: "",
    systemPrompt: assembled.system,
    toolsSchema: "",
  })
  assert.ok(approxTokens < 1000, `expected lean Pi-style prompt < 1000 tokens, got ${approxTokens}`)

  // 2. Cache-friendly static-first ordering: preamble < Guidelines < APPEND_SYSTEM.md < AGENTS.md < Current working directory
  const stateDir = agentStateDir()
  await writeFile(join(stateDir, "APPEND_SYSTEM.md"), "Always explain tradeoffs briefly.", "utf8")
  await writeFile(join(wsDirA, "AGENTS.md"), "Project A uses strict TypeScript.", "utf8")
  await writeFile(join(wsDirB, "AGENTS.md"), "Project B prefers Python 3.12.", "utf8")

  await rctx.agent.run({ userText: "hello" })
  const run1System = seenSystems.at(-1) ?? ""
  const idxPreamble = run1System.indexOf(DEFAULT_PREAMBLE)
  const idxGuidelines = run1System.indexOf("Guidelines:\n")
  const idxAppend = run1System.indexOf("Always explain tradeoffs briefly.")
  const idxProject = run1System.indexOf("# Project Context")
  const idxEnv = run1System.indexOf(`Current working directory: ${wsDirA}`)
  assert.ok(idxPreamble >= 0 && idxGuidelines > idxPreamble, "preamble must precede Guidelines")
  assert.ok(idxAppend > idxGuidelines, "APPEND_SYSTEM.md must follow Guidelines")
  assert.ok(idxProject > idxAppend, "AGENTS.md project context must follow APPEND_SYSTEM.md")
  assert.ok(idxEnv > idxProject, "dynamic date/cwd must stay at the very end for prompt cache stability")
  assert.ok(run1System.includes("Project A uses strict TypeScript."))

  // 3. Switching session updates AGENTS.md and cwd cleanly
  const sB = rctx.sessions.create({ cwd: wsDirB, name: "prompt-b" })
  rctx.sessions.select(sB.sessionId)
  await rctx.agent.run({ userText: "switch" })
  const run2System = seenSystems.at(-1) ?? ""
  assert.ok(run2System.includes("Project B prefers Python 3.12."))
  assert.ok(!run2System.includes("Project A uses strict TypeScript."))
  assert.ok(run2System.includes(`Current working directory: ${wsDirB}`))

  // 4. SYSTEM.md overrides default preamble while preserving Guidelines and APPEND_SYSTEM.md
  await writeFile(join(stateDir, "SYSTEM.md"), "You are Custom-Agent, a specialized reviewer.", "utf8")
  await syncSystemPromptSections(rctx)
  const overridden = rctx.prompt.assemble().system
  assert.ok(overridden.includes("You are Custom-Agent, a specialized reviewer."))
  assert.ok(!overridden.includes(DEFAULT_PREAMBLE), "SYSTEM.md should replace DEFAULT_PREAMBLE")
  assert.ok(overridden.includes("Guidelines:\n"), "SYSTEM.md override should still keep active tool Guidelines")
  assert.ok(overridden.includes("Always explain tradeoffs briefly."), "APPEND_SYSTEM.md should still apply")

  // 5. Runtime with enableDelegation: false omits delegate guideline
  const childRuntime = await installAgentRuntime(ctx.isolate("agent").isolate("sessions").isolate("prompt").isolate("toolRegistry").isolate("approval").isolate("jobs"), {
    provider: "sp-test",
    enableDelegation: false,
  })
  const childSystem = childRuntime.context.prompt.assemble().system
  assert.ok(!childSystem.includes("Use delegate"), "disabled delegate tool must not emit its guideline")

  // 6. Progressive SKILL.md discovery (.agents/skills, .mini-agent/skills, user skills, MINI_AGENT_SKILLS_DIRS)
  const extraSkillRoot = await mkdtemp(join(tmpdir(), "mini-agent-extra-skills-"))
  const prevSkillsEnv = process.env.MINI_AGENT_SKILLS_DIRS
  try {
    await mkdir(join(wsDirA, ".agents", "skills", "cls-debug"), { recursive: true })
    await writeFile(
      join(wsDirA, ".agents", "skills", "cls-debug", "SKILL.md"),
      [
        "---",
        "name: cls-debug",
        "description: >",
        "  Diagnose Next.js Cumulative Layout Shift",
        "  using Playwright traces.",
        "---",
        "",
        "# Full Instructions",
        "SECRET_BODY_THAT_MUST_NOT_BE_INLINED",
      ].join("\n"),
      "utf8",
    )
    await mkdir(join(extraSkillRoot, "extra-tool"), { recursive: true })
    await writeFile(
      join(extraSkillRoot, "extra-tool", "SKILL.md"),
      "---\nname: extra-tool\ndescription: Custom external skill\n---\n\nBody text.\n",
      "utf8",
    )
    process.env.MINI_AGENT_SKILLS_DIRS = extraSkillRoot

    rctx.sessions.select(sA.sessionId)
    await syncSystemPromptSections(rctx)
    const withSkills = rctx.prompt.assemble().system

    const idxAppendSkills = withSkills.indexOf("Always explain tradeoffs briefly.")
    const idxSkillsSection = withSkills.indexOf("# Available Skills")
    const idxProjectSkills = withSkills.indexOf("# Project Context")
    assert.ok(idxSkillsSection > idxAppendSkills, "skills index must follow APPEND_SYSTEM.md")
    assert.ok(idxProjectSkills > idxSkillsSection, "skills index must precede Project Context")
    assert.ok(
      withSkills.includes("Diagnose Next.js Cumulative Layout Shift using Playwright traces."),
      "multiline YAML description must be extracted cleanly",
    )
    assert.ok(withSkills.includes("extra-tool"), "MINI_AGENT_SKILLS_DIRS skill must be discovered")
    assert.ok(
      !withSkills.includes("SECRET_BODY_THAT_MUST_NOT_BE_INLINED"),
      "progressive disclosure must not inline full SKILL.md body into system prompt",
    )
  } finally {
    if (prevSkillsEnv === undefined) delete process.env.MINI_AGENT_SKILLS_DIRS
    else process.env.MINI_AGENT_SKILLS_DIRS = prevSkillsEnv
    await rm(extraSkillRoot, { recursive: true, force: true })
  }

  // 7. Midnight date freeze per session (prevents 100% KV cache invalidation across 00:00)
  //    + delivery self-check guidelines in default prompt
  assert.ok(
    assembled.system.includes("verify every requested file path"),
    "default guidelines should instruct verifying requested deliverables on disk",
  )
  assert.ok(
    assembled.system.includes("non-zero"),
    "default guidelines should instruct diagnosing non-zero exits or failing checks",
  )
  const sMidnight = rctx.sessions.create({ cwd: wsDirA, name: "midnight-freeze" })
  rctx.sessions.select(sMidnight.sessionId)
  await syncSystemPromptSections(rctx, { now: () => new Date(2026, 11, 3, 23, 59, 0) })
  const beforeMidnight = rctx.prompt.assemble().system
  assert.ok(beforeMidnight.includes("Current date: 2026-12-03"))

  await syncSystemPromptSections(rctx, { now: () => new Date(2026, 11, 4, 0, 1, 0) })
  const afterMidnightSameSession = rctx.prompt.assemble().system
  assert.ok(
    afterMidnightSameSession.includes("Current date: 2026-12-03"),
    "same session crossing midnight must keep its frozen start date for prompt cache stability",
  )

  const sNextDay = rctx.sessions.create({ cwd: wsDirA, name: "next-day" })
  rctx.sessions.select(sNextDay.sessionId)
  await syncSystemPromptSections(rctx, { now: () => new Date(2026, 11, 4, 0, 1, 0) })
  const nextDaySession = rctx.prompt.assemble().system
  assert.ok(
    nextDaySession.includes("Current date: 2026-12-04"),
    "a new session created on the next day must pick up the new local date",
  )

  await childRuntime.dispose()
  await runtime.dispose()
  await ctx.fiber.dispose()
  console.log("system prompt assembly acceptance passed")
} finally {
  await rm(wsDirA, { recursive: true, force: true })
  await rm(wsDirB, { recursive: true, force: true })
}
