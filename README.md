# Mini-Harness

A lightweight, terminal-native, event-sourced AI Agent runtime built with TypeScript and [`@deepseek-ai/cordis`](https://github.com/deepseek-ai/deepseek-harness) (single runtime dependency), featuring crash-resilient session logs, tool-pair-safe context compaction, concurrent tool scheduling with ordered commit, isolated subagent delegation, and a Claude Code-style TUI.

## Architecture

```mermaid
flowchart TB
  CLI["CLI Entrypoint (mini-agent/index.ts)"]
  CLI --> TUI["TuiPlugin (Terminal UI)"]

  subgraph Core["Root Cordis Context"]
    WS["WorkspaceRegistry"]
    LLM["LlmService (OpenAI-Compatible Factory + Retry/SSE)"]
    SUB["SubagentService (Isolated Child Runtimes)"]
  end

  subgraph Runtime["Isolated Agent Runtime (installAgentRuntime)"]
    AGENT["AgentPlugin (Driver Loop + Overflow Recovery)"]
    PROMPT["PromptService (Ordered System Sections + Tool Schemas)"]
    SESS["SessionPlugin + SessionCatalog + Event-Sourced JSONL Store"]
    REG["ToolRegistry (Schema Validation -> Guard -> Policy -> Approval)"]
    APPROVAL["ApprovalService (Abort-Safe Waterfall)"]
    JOBS["JobService (Bounded Background Jobs + Agent Wakeup)"]
  end

  TUI --> Runtime
  SUB -. "isolateAgentRuntime()" .-> Runtime
  AGENT --> LLM
  AGENT --> PROMPT
  AGENT --> SESS
  AGENT --> REG
  REG --> APPROVAL
  REG --> JOBS
```

## Key Engineering Highlights

- **Single-Dependency Plugin Runtime (`@deepseek-ai/cordis`)**: Every agent activation runs in an isolated Cordis service scope (`isolateAgentRuntime`) with deterministic reverse Fiber teardown and rollback on partial initialization failure.
- **Event-Sourced Session Persistence & Crash Recovery**:
  - Append-only JSONL log with monotonic sequence numbers (`seq`), atomic catalog indexing with `(size, mtimeMs)` incremental caching, and tolerance for truncated trailing crash lines.
  - Automatic recovery (`recoverInterruptedTurn`) heals unfinished turns, dangling compaction markers, and orphaned `tool_calls` (via synthetic error `tool/result`s) so sessions are never poisoned.
- **Tool-Pair-Safe Context Compaction & Usage-Anchored Metering**:
  - Proactive token-pressure compaction and reactive `CONTEXT_WINDOW_EXCEEDED` waterfall retry using non-destructive `surfaceOp: replace` ranges while keeping raw audit logs intact and never splitting tool call/result pairs.
  - CJK-aware `UsageAnchoredTokenMeter` calibrated from live provider `inputTokens` (with `stream_options.include_usage` and `cachedInputTokens` tracking).
- **Concurrent Tool Scheduler & Ordered Committer**:
  - Read-only exploration tools (`read`, `list`, `glob`, `grep`) execute concurrently up to `maxParallel`, while mutating/shell tools (`write`, `edit`, `bash`) form exclusive barriers; out-of-order completions are committed strictly in original model order (`createOrderedCommitter`).
- **Ordered Security Pipeline**:
  - `ToolRegistry` enforces `Tool Lookup -> JSON Schema Validation -> Symlink-Safe Workspace Guard (realpath) -> Approval Policy -> Execution`, preventing unauthorized host path traversal before any human prompt is shown.
- **Resilient Process & Subagent Execution**:
  - `bash` runs via `spawn` with detached process-group termination (`SIGTERM` -> `SIGKILL`), timeouts, output caps, and session-scoped background job wakeup.
  - Bounded-depth `delegate` subagents run in isolated runtimes and forward approvals cleanly to the parent TUI without re-entry or parent session pollution.
- **Terminal-Native TUI**:
  - Interactive workspace & session pickers, wide-character/UTF-16-safe input editing, collapsible tool inspection, concurrent approval queue with subagent attribution, and clean signal/cursor recovery.

## Quick Start

### Prerequisites

- Node.js `>= 24`
- pnpm

### Setup & Run

```bash
pnpm install
pnpm run mini-agent
```

Inside the TUI, configure your provider, API key, and model interactively (stored per-user in `<stateDir>/auth.json` with `0600` permissions and `<stateDir>/settings.json`, no `.env` required):

- `/provider` — choose `qwen` or `deepseek` and enter/clear your API key
- `/model` — fetch live models from the provider's `/models` endpoint and switch models

```bash
# Temporarily override provider via CLI flag
pnpm run mini-agent -- --provider deepseek
pnpm run mini-agent -- --help
```

## Verification & Testing

Run TypeScript typechecking and the full isolated acceptance test suite:

```bash
pnpm run check
```

Or run individually:

```bash
pnpm run typecheck
pnpm run test
```

## Configuration

See [`.env.example`](.env.example) for all supported environment variables (`MINI_AGENT_PROVIDER`, `DASHSCOPE_API_KEY` / `DEEPSEEK_API_KEY`, `QWEN_THINKING` / `DEEPSEEK_THINKING`, `MINI_AGENT_HOME`, etc.).
