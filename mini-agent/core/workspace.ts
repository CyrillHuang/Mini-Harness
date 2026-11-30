import { realpathSync, statSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { Service, type Context } from "@deepseek-ai/cordis"
import { readJsonSafeSync, writeJsonAtomicSync } from "./fs-atomic.js"
import { agentStateDir } from "../session/storage-path.js"

declare module "@deepseek-ai/cordis" {
  interface Context {
    workspaceRegistry: WorkspaceRegistry
  }
}

export type Workspace = Readonly<{
  id: string
  path: string
  title: string
}>

export class WorkspaceRegistry extends Service {
  private readonly records = new Map<string, Workspace>()
  private readonly order: string[] = []
  private readonly file = join(agentStateDir(), "workspaces.json")

  constructor(ctx: Context) {
    super(ctx, "workspaceRegistry")
    this.loadSaved()

    ctx.effect(() => {
      return () => {
        this.records.clear()
        this.order.length = 0
      }
    }, "workspaceRegistry in-memory cache")
  }

  create(path: string, title?: string): Workspace {
    const canonicalPath = realpathSync(resolve(path))
    if (!statSync(canonicalPath).isDirectory()) {
      throw new Error(`workspace path is not a directory: ${canonicalPath}`)
    }

    const existing = [...this.records.values()].find(
      (workspace) => workspace.path === canonicalPath,
    )
    if (existing) return existing

    const workspace: Workspace = {
      id: randomUUID(),
      path: canonicalPath,
      title: title?.trim() || basename(canonicalPath) || canonicalPath,
    }

    this.records.set(workspace.id, workspace)
    this.order.unshift(workspace.id)
    this.persist()
    return workspace
  }

  list(): Workspace[] {
    return this.order.map((id) => this.records.get(id) as Workspace)
  }

  private loadSaved(): void {
    const raw = readJsonSafeSync(this.file)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return
    const saved = raw as { version?: unknown; workspaces?: unknown }
    if (saved.version !== 1 || !Array.isArray(saved.workspaces)) return

    for (const candidate of saved.workspaces) {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        typeof (candidate as Workspace).id !== "string" ||
        typeof (candidate as Workspace).path !== "string" ||
        typeof (candidate as Workspace).title !== "string"
      ) continue
      const workspace = candidate as Workspace
      if (this.records.has(workspace.id)) continue
      this.records.set(workspace.id, workspace)
      this.order.push(workspace.id)
    }
  }

  private persist(): void {
    writeJsonAtomicSync(this.file, { version: 1, workspaces: this.list() })
  }
}
