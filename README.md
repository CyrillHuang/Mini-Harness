# Mini-Harness

English | [中文](README_zh.md)

A lightweight terminal AI coding agent built with TypeScript and [`@deepseek-ai/cordis`](https://github.com/deepseek-ai/deepseek-harness).

## Quick Start

Requires **Node.js >= 24** and **pnpm** (on Linux/WSL2, install `bubblewrap` for the default OS sandbox).

```bash
pnpm install
pnpm run mini-agent
```

Run `/provider` and `/model` inside the app to configure your API key and model.

## Features

- **Multi-Provider**: Supports DeepSeek and Qwen via `/provider` and `/model`.
- **Sessions & Auto Compaction**: Persistent per-project sessions with crash recovery, `/resume`, and automatic context compaction.
- **Subagents & Concurrency**: Isolated `delegate` subagents with expandable live traces, concurrent read-only tools, and background `bash` jobs.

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
| `/resume` `/rename` `/status` | Manage workspaces & sessions, inspect current status |
| `/jobs` `/subagents` `/prompt` `/help` | Inspect jobs, subagents, system prompt, and commands |

## Development

```bash
pnpm run check
```
