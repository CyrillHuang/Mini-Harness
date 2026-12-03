# Mini-Harness

English | [中文](README_zh.md)

A lightweight terminal AI coding agent built with TypeScript and [`@deepseek-ai/cordis`](https://github.com/deepseek-ai/deepseek-harness).

## Quick Start

Requires **Node.js >= 24** and **pnpm** (on Linux/WSL2, install `bubblewrap` for the default OS sandbox; installing `ripgrep` accelerates search).

```bash
pnpm install
pnpm run mini-agent
```

Or link globally to launch directly in any project directory:

```bash
pnpm link --global
mini-agent                    # Start a new session in the current directory
mini-agent -c                 # Continue the latest session in the current directory
mini-agent -r                 # Pick a previous session to resume
mini-agent -p "Summarize repo" [--json]  # Non-interactive headless mode (supports piped stdin)
```

Run `/provider` and `/model` inside the app to configure your API key and model.

## Features

- **Multi-Provider**: Supports DeepSeek and Qwen via `/provider`, `/model`, and `/effort`.
- **Safe Editing & Rollback**: Read-before-edit and external-change guards, unified diff previews, and `/undo` to revert the last turn's file changes.
- **Sessions & Mid-turn Steer**: Persistent per-project sessions with crash recovery, manual/auto compaction (`/compact`), and live steering while running.
- **Subagents & Code Search**: Concurrent read-only `explore` and isolated `worker` subagents, `.gitignore`-aware search (using `rg` when available), and background `bash` jobs.

## Security

| Layer | Description |
| :--- | :--- |
| **Workspace Guard** | Restricts file tools to the active workspace |
| **L0 Rules** | User-configurable `deny` / `ask` / `allow` rules (`/permissions`) |
| **Approval Modes** | `/mode default` (ask before sensitive actions) or `/mode auto` (fail-closed LLM review) |
| **OS Sandbox** | `bwrap` (Linux) / `sandbox-exec` (macOS), default `workspace-write` and offline (`/sandbox`) |

## Commands

| Command | Description |
| :--- | :--- |
| `/provider` `/model` `/effort` | Switch provider, API key, model, and reasoning effort |
| `/mode` `/permissions` `/sandbox` | Configure approval mode, L0 rules, and OS sandbox |
| `/resume` `/clear` `/compact` `/undo` | Switch sessions, start fresh, compact context, or undo the last turn |
| `/rename` `/status` `/jobs` `/subagents` | Rename session and inspect runtime status, background jobs, and subagents |
| `/prompt` `/help` | Inspect the active system prompt and available commands |

## Development

```bash
pnpm run check
```
