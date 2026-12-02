import { displayWidth, wrapLine } from "./terminal.js"
import type { DiffSpanPart, TuiTheme } from "./theme.js"

type ChangedRange = Readonly<{
  start: number
  end: number
}>

type InlineDiffItem =
  | { kind: "hunk-gap" }
  | {
      kind: "line"
      mode: "context" | "remove" | "add"
      lineNo: number
      text: string
      changedRange?: ChangedRange
    }
  | { kind: "omitted"; text: string }

export type RenderDiffOptions = Readonly<{
  columns: number
  indent?: string
  maxLines?: number
  expandHint?: string
}>

export function isUnifiedDiffResult(text: string): boolean {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ""
  return (
    text.includes("\n@@ ") ||
    text.includes("\n--- ") ||
    /^(Created|Updated|Edited) .+ \(\+\d+ -\d+\)$/.test(firstLine)
  )
}

export function parseDiffStatsFromResult(
  text: string,
): { added: number; removed: number } | undefined {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ""
  const match = /\(\+(\d+) -(\d+)\)$/.exec(firstLine)
  if (!match) return undefined
  return {
    added: Number(match[1]),
    removed: Number(match[2]),
  }
}

/**
 * 单栏行内 Unified Diff 渲染（保持行号对齐布局 + DSH 风格柔和底色与词级变更高亮）：
 * - 隐藏原始 --- / +++ / @@ 补丁头噪音；
 * - 对成对替换行自动做行内词级对比，仅高亮真正变化的片段，未变片段保持柔和银白；
 * - 默认折叠态展示前若干行预览并提示 Ctrl+E 展开完整 Diff。
 */
export function renderInlineDiff(
  diffText: string,
  theme: TuiTheme,
  options: RenderDiffOptions,
): string[] {
  const indent = options.indent ?? "  "
  const parsed = parseUnifiedDiffItems(diffText)
  if (parsed.items.length === 0) {
    return parsed.summaryHeader ? [indent + theme.muted(parsed.summaryHeader)] : []
  }

  const lineNoWidth = Math.max(2, String(parsed.maxLineNo).length)
  // Gutter 形如 "  42 │ " / "  44 - " / "  44 + "
  const gutterPlainWidth = lineNoWidth + 3
  const indentWidth = displayWidth(indent)
  const rowWidth = Math.max(12, options.columns - indentWidth)
  const codeWidth = Math.max(8, rowWidth - gutterPlainWidth)

  const allVisualLines: string[] = []
  for (const item of parsed.items) {
    if (item.kind === "hunk-gap") {
      allVisualLines.push(indent + theme.muted(`${" ".repeat(lineNoWidth)} ⋮`))
      continue
    }

    if (item.kind === "omitted") {
      allVisualLines.push(indent + theme.muted(item.text))
      continue
    }

    const cleanCode = item.text
    const chunks = wrapLine(cleanCode, codeWidth)
    const numStr = String(item.lineNo).padStart(lineNoWidth, " ")
    const contPad = " ".repeat(lineNoWidth)

    let charOffset = 0
    chunks.forEach((chunk, idx) => {
      const chunkStart = charOffset
      const chunkEnd = chunkStart + chunk.length
      charOffset = chunkEnd

      if (item.mode === "context") {
        const prefix = idx === 0 ? `${numStr} │ ` : `${contPad} │ `
        allVisualLines.push(indent + theme.muted(prefix) + theme.result(chunk))
        return
      }

      const sign = item.mode === "remove" ? "-" : "+"
      const gutter = idx === 0 ? `${numStr} ${sign} ` : `${contPad}   `
      const parts = sliceChunkParts(chunk, chunkStart, item.changedRange)
      const usedWidth = displayWidth(gutter) + displayWidth(chunk)
      const trailingPad = " ".repeat(Math.max(0, rowWidth - usedWidth))

      const styled = item.mode === "remove"
        ? theme.diffRemoveRow(gutter, parts, trailingPad)
        : theme.diffAddRow(gutter, parts, trailingPad)
      allVisualLines.push(indent + styled)
    })
  }

  if (options.maxLines !== undefined && allVisualLines.length > options.maxLines) {
    const hidden = allVisualLines.length - options.maxLines
    const hintSuffix = options.expandHint ? ` — ${options.expandHint}` : ""
    return [
      ...allVisualLines.slice(0, options.maxLines),
      theme.muted(`${indent}… (+${hidden} more lines${hintSuffix})`),
    ]
  }

  return allVisualLines
}

function sliceChunkParts(
  chunk: string,
  chunkStart: number,
  changedRange: ChangedRange | undefined,
): DiffSpanPart[] {
  if (!changedRange) {
    return [{ text: chunk, changed: true }]
  }
  const relStart = Math.max(0, Math.min(chunk.length, changedRange.start - chunkStart))
  const relEnd = Math.max(relStart, Math.min(chunk.length, changedRange.end - chunkStart))

  const parts: DiffSpanPart[] = []
  if (relStart > 0) {
    parts.push({ text: chunk.slice(0, relStart), changed: false })
  }
  if (relEnd > relStart) {
    parts.push({ text: chunk.slice(relStart, relEnd), changed: true })
  }
  if (relEnd < chunk.length) {
    parts.push({ text: chunk.slice(relEnd), changed: false })
  }
  return parts.length > 0 ? parts : [{ text: chunk, changed: false }]
}

function parseUnifiedDiffItems(diffText: string): {
  summaryHeader?: string
  items: InlineDiffItem[]
  maxLineNo: number
} {
  const rawLines = diffText.replace(/\r\n/g, "\n").split("\n")
  let summaryHeader: string | undefined
  const items: InlineDiffItem[] = []
  let maxLineNo = 1

  let inHunk = false
  let hunkCount = 0
  let oldLine = 1
  let newLine = 1
  let pendingRemoves: Array<{ lineNo: number; text: string }> = []
  let pendingAdds: Array<{ lineNo: number; text: string }> = []

  const flushPending = () => {
    if (pendingRemoves.length === 0 && pendingAdds.length === 0) return

    const pairCount = Math.min(pendingRemoves.length, pendingAdds.length)
    const removeRanges: Array<ChangedRange | undefined> = new Array(pendingRemoves.length)
    const addRanges: Array<ChangedRange | undefined> = new Array(pendingAdds.length)

    for (let i = 0; i < pairCount; i += 1) {
      const remText = pendingRemoves[i]!.text
      const addText = pendingAdds[i]!.text
      const spans = computeIntralineSpans(remText, addText)
      if (spans) {
        removeRanges[i] = spans.left
        addRanges[i] = spans.right
      }
    }

    pendingRemoves.forEach((rem, idx) => {
      items.push({
        kind: "line",
        mode: "remove",
        lineNo: rem.lineNo,
        text: rem.text,
        ...(removeRanges[idx] ? { changedRange: removeRanges[idx] } : {}),
      })
    })
    pendingAdds.forEach((add, idx) => {
      items.push({
        kind: "line",
        mode: "add",
        lineNo: add.lineNo,
        text: add.text,
        ...(addRanges[idx] ? { changedRange: addRanges[idx] } : {}),
      })
    })

    pendingRemoves = []
    pendingAdds = []
  }

  for (const line of rawLines) {
    if (!inHunk && /^(Created|Updated|Edited) .+ \(\+\d+ -\d+\)$/.test(line)) {
      summaryHeader = line
      continue
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      continue
    }
    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunkMatch) {
      flushPending()
      if (hunkCount > 0) {
        items.push({ kind: "hunk-gap" })
      }
      hunkCount += 1
      inHunk = true
      oldLine = Math.max(1, Number(hunkMatch[1]))
      newLine = Math.max(1, Number(hunkMatch[2]))
      continue
    }
    if (!inHunk) continue

    if (line.startsWith("... (") && line.endsWith("omitted)")) {
      flushPending()
      items.push({ kind: "omitted", text: line })
      continue
    }

    if (line.startsWith("-")) {
      const no = oldLine++
      if (no > maxLineNo) maxLineNo = no
      pendingRemoves.push({ lineNo: no, text: line.slice(1).replace(/\t/g, "  ") })
    } else if (line.startsWith("+")) {
      const no = newLine++
      if (no > maxLineNo) maxLineNo = no
      pendingAdds.push({ lineNo: no, text: line.slice(1).replace(/\t/g, "  ") })
    } else if (line.startsWith(" ")) {
      flushPending()
      oldLine += 1
      const no = newLine++
      if (no > maxLineNo) maxLineNo = no
      items.push({
        kind: "line",
        mode: "context",
        lineNo: no,
        text: line.slice(1).replace(/\t/g, "  "),
      })
    }
  }

  flushPending()
  return {
    ...(summaryHeader ? { summaryHeader } : {}),
    items,
    maxLineNo,
  }
}

/** 计算成对删除/新增行的公共前后缀，返回各自真正发生变化的字符区间。 */
function computeIntralineSpans(
  left: string,
  right: string,
): { left: ChangedRange; right: ChangedRange } | undefined {
  const minLen = Math.min(left.length, right.length)
  let prefix = 0
  while (prefix < minLen && left.charCodeAt(prefix) === right.charCodeAt(prefix)) {
    prefix += 1
  }
  // 防止切碎 UTF-16 代理对
  if (prefix > 0 && isHighSurrogate(left.charCodeAt(prefix - 1))) {
    prefix -= 1
  }

  let suffix = 0
  const maxSuffix = minLen - prefix
  while (
    suffix < maxSuffix &&
    left.charCodeAt(left.length - 1 - suffix) === right.charCodeAt(right.length - 1 - suffix)
  ) {
    suffix += 1
  }
  if (suffix > 0 && isLowSurrogate(left.charCodeAt(left.length - suffix))) {
    suffix -= 1
  }

  // 公共前后缀过短时按整行变更染色，避免无关单字符造成视觉碎片。
  if (prefix + suffix < 3) return undefined

  return {
    left: { start: prefix, end: left.length - suffix },
    right: { start: prefix, end: right.length - suffix },
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}
