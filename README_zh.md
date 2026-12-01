# Mini-Harness

[English](README.md) | 中文

基于 TypeScript 与 [`@deepseek-ai/cordis`](https://github.com/deepseek-ai/deepseek-harness) 构建的轻量级终端 AI 编程 Agent。

## 快速开始

需要 **Node.js >= 24** 和 **pnpm**（Linux/WSL2 下安装 `bubblewrap` 即可使用默认 OS 沙箱）。

```bash
pnpm install
pnpm run mini-agent
```

启动后在应用内使用 `/provider` 和 `/model` 配置 API Key 与模型。

## 核心特性

- **多提供商**：支持 DeepSeek 和千问（Qwen），通过 `/provider`、`/model` 切换。
- **会话与自动压缩**：按项目持久化会话，支持崩溃恢复、`/resume` 切换与自动上下文压缩。
- **子 Agent 与并发**：支持可实时展开的隔离 `delegate` 子 Agent、只读工具并发与后台 `bash` 任务。

## 安全分层

| 层级 | 说明 |
| :--- | :--- |
| **工作区守卫** | 限制文件工具仅在当前工作区内操作 |
| **L0 规则** | 用户可自定义的 `deny` / `ask` / `allow` 规则（`/permissions`） |
| **审批模式** | `/mode default`（敏感操作询问）或 `/mode auto`（失败即拦截的自动评审） |
| **OS 沙箱** | `bwrap`（Linux）/ `sandbox-exec`（macOS），默认 `workspace-write` 且断网（`/sandbox`） |

## 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `/provider` `/model` `/effort` | 切换服务商、API Key、模型与思考强度 |
| `/mode` `/permissions` `/sandbox` | 切换审批模式、管理 L0 规则、配置 OS 沙箱 |
| `/resume` `/rename` `/status` | 管理工作区与会话、重命名、查看状态 |
| `/jobs` `/subagents` `/prompt` `/help` | 查看后台任务、子 Agent、提示词与帮助 |

## 开发与验证

```bash
pnpm run check
```
