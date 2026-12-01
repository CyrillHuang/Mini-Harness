export type EditOperation = Readonly<{
  oldText: string
  newText: string
  replaceAll?: boolean
}>

export type DiffSummary = Readonly<{
  added: number
  removed: number
  diffText: string
  omittedLines: number
}>

const DEFAULT_CONTEXT_LINES = 3
const MAX_LCS_LINES = 600
const DEFAULT_MAX_OUTPUT_LINES = 120

/** 解析并校验单处或批量 edits 参数；返回错误信息或规范化后的操作列表。 */
export function parseEditOperations(
  args: Record<string, unknown>,
): { ok: true; operations: EditOperation[] } | { ok: false; error: string } {
  const hasSingle = args.oldText !== undefined || args.newText !== undefined
  const hasBatch = args.edits !== undefined

  if (hasSingle && hasBatch) {
    return {
      ok: false,
      error: "edit accepts either { oldText, newText } or { edits: [...] }, not both",
    }
  }

  if (hasBatch) {
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      return { ok: false, error: "edit field \"edits\" must be a non-empty array" }
    }
    const operations: EditOperation[] = []
    for (let i = 0; i < args.edits.length; i += 1) {
      const item = args.edits[i]
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: `edits[${i}] must be an object` }
      }
      const rec = item as Record<string, unknown>
      if (typeof rec.oldText !== "string") {
        return { ok: false, error: `edits[${i}].oldText must be a string` }
      }
      if (typeof rec.newText !== "string") {
        return { ok: false, error: `edits[${i}].newText must be a string` }
      }
      if (rec.replaceAll !== undefined && typeof rec.replaceAll !== "boolean") {
        return { ok: false, error: `edits[${i}].replaceAll must be a boolean` }
      }
      const check = validateOperation(rec.oldText, rec.newText, `edits[${i}]`)
      if (check) return { ok: false, error: check }
      operations.push({
        oldText: rec.oldText,
        newText: rec.newText,
        ...(rec.replaceAll !== undefined ? { replaceAll: rec.replaceAll } : {}),
      })
    }
    return { ok: true, operations }
  }

  if (typeof args.oldText !== "string" || typeof args.newText !== "string") {
    return {
      ok: false,
      error: "edit requires either { oldText, newText } or { edits: [{ oldText, newText }] }",
    }
  }
  const check = validateOperation(args.oldText, args.newText, "edit")
  if (check) return { ok: false, error: check }
  return {
    ok: true,
    operations: [
      {
        oldText: args.oldText,
        newText: args.newText,
        ...(typeof args.replaceAll === "boolean" ? { replaceAll: args.replaceAll } : {}),
      },
    ],
  }
}

function validateOperation(oldText: string, newText: string, label: string): string | undefined {
  if (oldText.length === 0) return `${label} oldText must not be empty`
  if (oldText === newText) return `${label} oldText and newText are identical`
  return undefined
}

/** 在内存中按顺序原子应用全部替换；任一处不匹配则整体报错，不产生半成品。 */
export function applyEditsToText(
  source: string,
  operations: readonly EditOperation[],
): { ok: true; updated: string; totalReplacements: number } | { ok: false; error: string } {
  let working = source
  let totalReplacements = 0

  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i]!
    const prefix = operations.length > 1 ? `edits[${i}]` : "edit"
    const occurrences = countOccurrences(working, op.oldText)
    if (occurrences === 0) {
      return { ok: false, error: `${prefix} found 0 matches for oldText` }
    }
    if (!op.replaceAll && occurrences !== 1) {
      return {
        ok: false,
        error: `${prefix} expected exactly one match, found ${occurrences} (set replaceAll=true to replace all)`,
      }
    }
    // 使用回调 () => op.newText 防止 $& / $$ / $1 等正则替换符号破坏代码。
    working = op.replaceAll
      ? working.replaceAll(op.oldText, () => op.newText)
      : working.replace(op.oldText, () => op.newText)
    totalReplacements += occurrences
  }

  return { ok: true, updated: working, totalReplacements }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let position = 0
  while (true) {
    const found = haystack.indexOf(needle, position)
    if (found < 0) return count
    count += 1
    position = found + needle.length
  }
}

type DiffOp =
  | { kind: "equal"; line: string; oldLineNo: number; newLineNo: number }
  | { kind: "remove"; line: string; oldLineNo: number }
  | { kind: "add"; line: string; newLineNo: number }

/** 生成带上下文行与行数截断保护的 Unified Diff。 */
export function buildUnifiedDiff(
  displayPath: string,
  before: string | undefined,
  after: string,
  options: {
    contextLines?: number
    maxOutputLines?: number
  } = {},
): DiffSummary {
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT_LINES
  const maxOutputLines = options.maxOutputLines ?? DEFAULT_MAX_OUTPUT_LINES

  const oldLines = before === undefined ? [] : splitContentLines(before)
  const newLines = splitContentLines(after)
  const ops = computeDiffOps(oldLines, newLines)

  let added = 0
  let removed = 0
  const changeIndices: number[] = []
  ops.forEach((op, idx) => {
    if (op.kind === "add") {
      added += 1
      changeIndices.push(idx)
    } else if (op.kind === "remove") {
      removed += 1
      changeIndices.push(idx)
    }
  })

  if (changeIndices.length === 0) {
    return { added: 0, removed: 0, diffText: "", omittedLines: 0 }
  }

  // 将相邻改动合并为带上下文行的 Hunk 区间。
  const groups: Array<{ start: number; end: number }> = []
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(ops.length - 1, idx + contextLines)
    const last = groups.at(-1)
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end)
    } else {
      groups.push({ start, end })
    }
  }

  const normalizedPath = displayPath.replace(/\\/g, "/")
  const headerLines = [
    before === undefined ? "--- /dev/null" : `--- a/${normalizedPath}`,
    `+++ b/${normalizedPath}`,
  ]
  const bodyLines: string[] = []

  for (const group of groups) {
    const slice = ops.slice(group.start, group.end + 1)
    let oldCount = 0
    let newCount = 0
    let oldStart = 0
    let newStart = 0

    for (const op of slice) {
      if (op.kind === "equal") {
        if (oldStart === 0) oldStart = op.oldLineNo
        if (newStart === 0) newStart = op.newLineNo
        oldCount += 1
        newCount += 1
      } else if (op.kind === "remove") {
        if (oldStart === 0) oldStart = op.oldLineNo
        oldCount += 1
      } else {
        if (newStart === 0) newStart = op.newLineNo
        newCount += 1
      }
    }

    if (before === undefined) oldStart = 0
    else if (oldStart === 0) oldStart = 1
    if (newStart === 0) newStart = newCount === 0 ? 0 : 1

    bodyLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const op of slice) {
      if (op.kind === "equal") bodyLines.push(` ${op.line}`)
      else if (op.kind === "remove") bodyLines.push(`-${op.line}`)
      else bodyLines.push(`+${op.line}`)
    }
  }

  let omittedLines = 0
  let visibleBody = bodyLines
  if (bodyLines.length > maxOutputLines) {
    visibleBody = bodyLines.slice(0, maxOutputLines)
    omittedLines = bodyLines.length - maxOutputLines
    visibleBody.push(`... (${omittedLines} more diff lines omitted)`)
  }

  return {
    added,
    removed,
    diffText: [...headerLines, ...visibleBody].join("\n"),
    omittedLines,
  }
}

export function formatFileMutationResult(
  action: "Created" | "Updated" | "Edited",
  displayPath: string,
  diff: DiffSummary,
): string {
  const header = `${action} ${displayPath} (+${diff.added} -${diff.removed})`
  return diff.diffText ? `${header}\n${diff.diffText}` : header
}

function splitContentLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n/g, "\n")
  const lines = normalized.split("\n")
  // 末尾换行符不视作额外空行，避免 diff 尾部出现伪空行噪音。
  if (lines.length > 0 && lines.at(-1) === "") {
    lines.pop()
  }
  return lines
}

function computeDiffOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let prefix = 0
  const maxPrefix = Math.min(oldLines.length, newLines.length)
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }

  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd -= 1
    newEnd -= 1
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i += 1) {
    ops.push({
      kind: "equal",
      line: oldLines[i]!,
      oldLineNo: i + 1,
      newLineNo: i + 1,
    })
  }

  const midOld = oldLines.slice(prefix, oldEnd)
  const midNew = newLines.slice(prefix, newEnd)

  if (midOld.length === 0 && midNew.length === 0) {
    // unchanged
  } else if (midOld.length + midNew.length > MAX_LCS_LINES) {
    for (let i = 0; i < midOld.length; i += 1) {
      ops.push({ kind: "remove", line: midOld[i]!, oldLineNo: prefix + i + 1 })
    }
    for (let j = 0; j < midNew.length; j += 1) {
      ops.push({ kind: "add", line: midNew[j]!, newLineNo: prefix + j + 1 })
    }
  } else {
    ops.push(...computeLcsOps(midOld, midNew, prefix + 1, prefix + 1))
  }

  const suffixLen = oldLines.length - oldEnd
  for (let k = 0; k < suffixLen; k += 1) {
    ops.push({
      kind: "equal",
      line: oldLines[oldEnd + k]!,
      oldLineNo: oldEnd + k + 1,
      newLineNo: newEnd + k + 1,
    })
  }
  return ops
}

function computeLcsOps(
  a: readonly string[],
  b: readonly string[],
  oldBaseLine: number,
  newBaseLine: number,
): DiffOp[] {
  const m = a.length
  const n = b.length
  const cols = n + 1
  const dp = new Uint16Array((m + 1) * cols)

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i * cols + j] = (dp[(i + 1) * cols + (j + 1)] ?? 0) + 1
      } else {
        const down = dp[(i + 1) * cols + j] ?? 0
        const right = dp[i * cols + (j + 1)] ?? 0
        dp[i * cols + j] = down >= right ? down : right
      }
    }
  }

  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({
        kind: "equal",
        line: a[i]!,
        oldLineNo: oldBaseLine + i,
        newLineNo: newBaseLine + j,
      })
      i += 1
      j += 1
    } else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + (j + 1)] ?? 0)) {
      ops.push({ kind: "remove", line: a[i]!, oldLineNo: oldBaseLine + i })
      i += 1
    } else {
      ops.push({ kind: "add", line: b[j]!, newLineNo: newBaseLine + j })
      j += 1
    }
  }
  while (i < m) {
    ops.push({ kind: "remove", line: a[i]!, oldLineNo: oldBaseLine + i })
    i += 1
  }
  while (j < n) {
    ops.push({ kind: "add", line: b[j]!, newLineNo: newBaseLine + j })
    j += 1
  }
  return ops
}
