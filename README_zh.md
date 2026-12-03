# Mini-Harness

[English](README.md) | 中文

基于 TypeScript 与 [`@deepseek-ai/cordis`](https://github.com/deepseek-ai/deepseek-harness) 构建的轻量级终端 AI 编程 Agent。

## 快速开始

需要 **Node.js >= 24** 和 **pnpm**（Linux/WSL2 下安装 `bubblewrap` 可启用默认 OS 沙箱；安装 `ripgrep` 可加速代码检索）。

```bash
pnpm install
pnpm run mini-agent
```

也可以全局链接后，在任意项目目录下直接启动：

```bash
pnpm link --global
mini-agent                    # 在当前目录开启新会话
mini-agent -c                 # 续接当前目录最近一次会话
mini-agent -r                 # 打开历史会话选择器
mini-agent -p "总结项目结构" [--json]  # 无头非交互模式（支持标准输入管道）
```

启动后在应用内使用 `/provider` 和 `/model` 配置 API Key 与模型。

## 核心特性

- **多提供商**：支持 DeepSeek 和千问（Qwen），通过 `/provider`、`/model`、`/effort` 切换。
- **安全编辑与回滚**：支持先读后改与外部改动防覆盖保护、统一 Diff 预览，以及 `/undo` 一键撤回上一轮文件修改。
- **会话与运行中纠偏**：按项目持久化会话，支持崩溃恢复、手动/自动上下文压缩（`/compact`），以及运行中直接输入插话纠偏。
- **子 Agent 与代码检索**：支持只读并发的 `explore` 与读写隔离的 `worker` 子 Agent、遵守 `.gitignore`（优先调用 `rg` 加速）的代码检索及后台 `bash` 任务。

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
| `/resume` `/clear` `/compact` `/undo` | 切换会话、清空重开、手动压缩上下文、撤销上一轮改动 |
| `/rename` `/status` `/jobs` `/subagents` | 重命名会话，查看状态、后台任务与子 Agent |
| `/prompt` `/help` | 查看当前系统提示词与命令帮助 |

## 开发与验证

```bash
pnpm run check
```
