export type SlashCommandSpec = Readonly<{
  name: string
  usage: string
  description: string
  takesArgs?: boolean
}>

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  {
    name: "/help",
    usage: "/help",
    description: "Show help and available commands",
  },
  {
    name: "/status",
    usage: "/status",
    description: "Show current session ID, workspace, model, and log path",
  },
  {
    name: "/prompt",
    usage: "/prompt",
    description: "Inspect the live assembled system prompt and active tools",
  },
  {
    name: "/clear",
    usage: "/clear",
    description: "Start a fresh blank session in the current workspace",
  },
  {
    name: "/compact",
    usage: "/compact [focus instructions]",
    description: "Manually compact conversation context with optional focus instructions",
  },
  {
    name: "/undo",
    usage: "/undo",
    description: "Undo the last turn and revert files modified by write/edit",
  },
  {
    name: "/resume",
    usage: "/resume",
    description: "Manage and switch workspaces & sessions (resume, rename, archive, delete)",
  },
  {
    name: "/provider",
    usage: "/provider [qwen|deepseek]",
    description: "Switch LLM provider or configure API key",
  },
  {
    name: "/model",
    usage: "/model [model-name]",
    description: "Switch active model for the current provider",
  },
  {
    name: "/effort",
    usage: "/effort [off|low|medium|high|max]",
    description: "Switch reasoning effort (off, low, medium, high, max)",
  },
  {
    name: "/mode",
    usage: "/mode [default|auto]",
    description: "Switch approval mode (default: ask sensitive, auto: L1 safety reviewer)",
  },
  {
    name: "/sandbox",
    usage: "/sandbox [off|workspace-write|read-only|net on|net off]",
    description: "Configure OS process sandbox for bash (bwrap / sandbox-exec)",
  },
  {
    name: "/permissions",
    usage: "/permissions [allow|ask|deny|remove <rule>]",
    description: "Inspect or edit L0 permission rules in settings.json",
  },
  {
    name: "/jobs",
    usage: "/jobs",
    description: "List background jobs in the current session",
  },
  {
    name: "/subagents",
    usage: "/subagents",
    description: "List delegated subagents in the current session",
  },
  {
    name: "/rename",
    usage: "/rename <new session name>",
    description: "Rename the current session",
    takesArgs: true,
  },
  {
    name: "/expand",
    usage: "/expand <tool number>",
    description: "Toggle details of the n-th tool call",
    takesArgs: true,
  },
  {
    name: "/collapse",
    usage: "/collapse",
    description: "Collapse all expanded tool calls",
  },
  {
    name: "/exit",
    usage: "/exit",
    description: "Quit Mini-Harness",
  },
]

/** 根据当前输入实时筛选匹配的斜杠命令（仅在输入未含空格的 / 前缀时激活）。 */
export function matchSlashCommands(input: string): SlashCommandSpec[] {
  if (!input.startsWith("/") || /\s/.test(input)) return []
  const query = input.slice(1).toLowerCase()
  if (!query) return [...SLASH_COMMANDS]

  const prefixMatches: SlashCommandSpec[] = []
  const containsMatches: SlashCommandSpec[] = []
  for (const cmd of SLASH_COMMANDS) {
    const bare = cmd.name.slice(1).toLowerCase()
    if (bare.startsWith(query)) {
      prefixMatches.push(cmd)
    } else if (bare.includes(query) || cmd.description.toLowerCase().includes(query)) {
      containsMatches.push(cmd)
    }
  }
  return [...prefixMatches, ...containsMatches]
}

/** 拆解一条斜杠命令为命令名和原始参数串。 */
export function parseSlashCommand(raw: string): { name: string; arg: string } {
  const trimmed = raw.trim()
  const spaceIndex = trimmed.search(/\s/)
  if (spaceIndex < 0) return { name: trimmed.toLowerCase(), arg: "" }
  return {
    name: trimmed.slice(0, spaceIndex).toLowerCase(),
    arg: trimmed.slice(spaceIndex + 1).trim(),
  }
}

export function findSlashCommand(name: string): SlashCommandSpec | undefined {
  return SLASH_COMMANDS.find((cmd) => cmd.name === name.toLowerCase())
}
