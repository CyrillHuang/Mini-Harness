import { randomUUID } from "node:crypto"
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { chmod, mkdir, realpath, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"

function tempPathFor(filePath: string): string {
  return `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
}

/** 同步原子写入文本文件（同目录临时文件 + rename）。 */
export function writeFileAtomicSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const temp = tempPathFor(filePath)
  try {
    writeFileSync(temp, content, "utf8")
    renameSync(temp, filePath)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      // ignore cleanup failure
    }
    throw error
  }
}

/** 异步原子写入文件（支持 UTF-8 文本或原始字节 Buffer，同目录临时文件 + rename）。 */
export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options?: { mode?: number },
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const temp = tempPathFor(filePath)
  try {
    if (typeof content === "string") {
      await writeFile(temp, content, "utf8")
    } else {
      await writeFile(temp, content)
    }
    if (options?.mode !== undefined) {
      await chmod(temp, options.mode & 0o7777).catch(() => undefined)
    }
    await rename(temp, filePath)
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

/** 同步原子写入 JSON 文件。 */
export function writeJsonAtomicSync(filePath: string, value: unknown): void {
  writeFileAtomicSync(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

/** 异步原子写入 JSON 文件。 */
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

/** 安全读取并解析 JSON 文件；不存在或损坏时返回 undefined，不崩溃启动流程。 */
export function readJsonSafeSync(filePath: string): unknown {
  let source: string
  try {
    source = readFileSync(filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  try {
    return JSON.parse(source) as unknown
  } catch {
    return undefined
  }
}

function isContainedIn(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * 向上找到最近已存在的祖先目录并做 realpath，再拼回剩余相对段。
 * 用于尚未创建的新文件/新子目录，同时防止父目录软链接逃逸出工作区。
 */
async function canonicalizeTarget(targetPath: string): Promise<string> {
  const pendingSegments: string[] = []
  let current = resolve(targetPath)
  while (true) {
    try {
      const real = await realpath(current)
      return pendingSegments.length > 0
        ? resolve(real, ...pendingSegments.reverse())
        : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error
      const parent = dirname(current)
      if (parent === current) return resolve(targetPath)
      const base = current.slice(parent.length).replace(/^[/\\]+/, "")
      if (base) pendingSegments.push(base)
      current = parent
    }
  }
}

function canonicalizeTargetSync(targetPath: string): string {
  const pendingSegments: string[] = []
  let current = resolve(targetPath)
  while (true) {
    try {
      const real = realpathSync(current)
      return pendingSegments.length > 0
        ? resolve(real, ...pendingSegments.reverse())
        : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error
      const parent = dirname(current)
      if (parent === current) return resolve(targetPath)
      const base = current.slice(parent.length).replace(/^[/\\]+/, "")
      if (base) pendingSegments.push(base)
      current = parent
    }
  }
}

export type WorkspacePathCheck =
  | { ok: true; resolved: string }
  | { ok: false; reason: string }

/** 异步校验目标路径是否在工作区内（解析软链接，防逃逸）。 */
export async function resolveWorkspacePath(
  workspaceCwd: string,
  targetPath: string,
): Promise<WorkspacePathCheck> {
  const realRoot = await canonicalizeTarget(workspaceCwd)
  const lexicalTarget = resolve(workspaceCwd, targetPath)
  if (!isContainedIn(resolve(workspaceCwd), lexicalTarget)) {
    return { ok: false, reason: "File path is outside the workspace." }
  }
  const realTarget = await canonicalizeTarget(lexicalTarget)
  if (!isContainedIn(realRoot, realTarget)) {
    return { ok: false, reason: "File path escapes the workspace via symlink." }
  }
  return { ok: true, resolved: realTarget }
}

/** 同步校验目标路径是否在工作区内（解析软链接，防逃逸）。 */
export function resolveWorkspacePathSync(
  workspaceCwd: string,
  targetPath: string,
): WorkspacePathCheck {
  const realRoot = canonicalizeTargetSync(workspaceCwd)
  const lexicalTarget = resolve(workspaceCwd, targetPath)
  if (!isContainedIn(resolve(workspaceCwd), lexicalTarget)) {
    return { ok: false, reason: "File path is outside the workspace." }
  }
  const realTarget = canonicalizeTargetSync(lexicalTarget)
  if (!isContainedIn(realRoot, realTarget)) {
    return { ok: false, reason: "File path escapes the workspace via symlink." }
  }
  return { ok: true, resolved: realTarget }
}
