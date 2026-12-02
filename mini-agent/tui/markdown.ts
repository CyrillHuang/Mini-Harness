import { marked, type Token, type Tokens } from "marked"
import { displayWidth, wrapLine } from "./terminal.js"
import type { TuiTheme } from "./theme.js"

const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g

/**
 * 基于标准 CommonMark + GFM 词法解析器（marked.lexer）的通用终端 Markdown 渲染器：
 * - 完整覆盖标题、段落、粗体/斜体/删除线、行内代码、围栏/缩进代码块、
 *   多层嵌套有序/无序/任务列表、引用块、分割线、链接/图片、实体转义以及 GFM 表格；
 * - 结合终端中英文宽字符计算（displayWidth / wrapLine），保证表格列与折行严格对齐。
 */
export function renderMarkdownLines(
  source: string,
  columns: number,
  theme: TuiTheme,
): string[] {
  if (!source) return []
  const safeCols = Math.max(8, columns)
  const normalized = source.replace(/\r\n/g, "\n")
  const tokens = marked.lexer(normalized, { gfm: true, breaks: false })
  const out = renderBlockTokens(tokens, safeCols, theme.color)

  // 去掉首尾多余空行，避免聊天流里出现大片留白。
  while (out.length > 0 && out[0] === "") out.shift()
  while (out.length > 0 && out.at(-1) === "") out.pop()
  return out
}

function renderBlockTokens(
  tokens: readonly Token[],
  width: number,
  color: boolean,
): string[] {
  const out: string[] = []
  let needBlankLine = false

  const pushBlock = (lines: string[]) => {
    if (lines.length === 0) return
    if (needBlankLine && out.length > 0 && out.at(-1) !== "") {
      out.push("")
    }
    out.push(...lines)
    needBlankLine = true
  }

  for (const token of tokens) {
    switch (token.type) {
      case "space":
        if (out.length > 0) needBlankLine = true
        break

      case "def":
        // 链接引用定义 [id]: url 不直接输出
        break

      case "heading": {
        const heading = token as Tokens.Heading
        const inline = renderInlineTokens(heading.tokens, color)
        const wrapped = wrapLine(inline, width)
        pushBlock(wrapped.map((line) => styleHeading(line, heading.depth, color)))
        break
      }

      case "paragraph": {
        const para = token as Tokens.Paragraph
        const inline = renderInlineTokens(para.tokens, color)
        pushBlock(wrapStyledParagraph(inline, width))
        break
      }

      case "text": {
        const textTok = token as Tokens.Text
        const inline = textTok.tokens
          ? renderInlineTokens(textTok.tokens, color)
          : decodeHtmlEntities(textTok.text)
        pushBlock(wrapStyledParagraph(inline, width))
        break
      }

      case "code": {
        const code = token as Tokens.Code
        pushBlock(renderCodeBlock(code, width, color))
        break
      }

      case "blockquote": {
        const quote = token as Tokens.Blockquote
        pushBlock(renderBlockquote(quote, width, color))
        break
      }

      case "list": {
        const list = token as Tokens.List
        pushBlock(renderList(list, width, color))
        break
      }

      case "table": {
        const table = token as Tokens.Table
        pushBlock(renderTable(table, width, color))
        break
      }

      case "hr": {
        const ruleWidth = Math.min(Math.max(8, width - 4), 48)
        pushBlock([styleBorder("  " + "─".repeat(ruleWidth), color)])
        break
      }

      case "html": {
        const html = token as Tokens.HTML
        const text = html.text.trimEnd()
        if (text) {
          pushBlock(
            text
              .split("\n")
              .flatMap((line) => wrapLine(line, width))
              .map((line) => styleDim(line, color)),
          )
        }
        break
      }

      default: {
        const raw = ("text" in token && typeof token.text === "string"
          ? token.text
          : token.raw
        ).trimEnd()
        if (raw) {
          pushBlock(raw.split("\n").flatMap((line) => wrapLine(line, width)))
        }
        break
      }
    }
  }

  return out
}

function renderCodeBlock(
  token: Tokens.Code,
  width: number,
  color: boolean,
): string[] {
  const lang = token.lang?.trim() ?? ""
  const header = lang ? `  ╭─ ${lang}` : "  ╭───"
  const lines: string[] = [styleBorder(header, color)]

  const prefixPlain = "  │ "
  const codeWidth = Math.max(4, width - displayWidth(prefixPlain))
  const styledPrefix = styleBorder(prefixPlain, color)

  const bodyLines = token.text.length === 0 ? [""] : token.text.split("\n")
  for (const rawLine of bodyLines) {
    const expanded = rawLine.replace(/\t/g, "  ")
    const isComment = /^\s*(\/\/|#|--)\s?/.test(expanded)
    for (const chunk of wrapLine(expanded, codeWidth)) {
      lines.push(
        styledPrefix + (isComment ? styleCodeComment(chunk, color) : styleCodeBody(chunk, color)),
      )
    }
  }

  // 流式未闭合围栏代码块先不画底边，闭合后再补齐底边。
  const isClosedFence =
    token.codeBlockStyle === "indented" ||
    /(?:^|\n)\s*(?:`{3,}|~{3,})\s*$/.test(token.raw.trimEnd())
  if (isClosedFence) {
    lines.push(styleBorder("  ╰───", color))
  }
  return lines
}

function renderBlockquote(
  token: Tokens.Blockquote,
  width: number,
  color: boolean,
): string[] {
  const barPlain = "  ▎ "
  const innerWidth = Math.max(4, width - displayWidth(barPlain))
  const innerLines = renderBlockTokens(token.tokens, innerWidth, color)
  const barStyled = styleAccent(barPlain, color)
  return innerLines.map((line) =>
    barStyled + (line.includes("\x1b[") ? line : styleQuoteText(line, color)),
  )
}

function renderList(
  list: Tokens.List,
  width: number,
  color: boolean,
): string[] {
  const out: string[] = []
  const startNum = typeof list.start === "number" ? list.start : 1

  list.items.forEach((item, index) => {
    if (list.loose && index > 0 && out.length > 0 && out.at(-1) !== "") {
      out.push("")
    }

    let markerPlain: string
    let markerStyled: string
    if (item.task) {
      markerPlain = item.checked ? "☑ " : "☐ "
      markerStyled = item.checked
        ? styleTaskChecked(markerPlain, color)
        : styleTaskUnchecked(markerPlain, color)
    } else if (list.ordered) {
      markerPlain = `${startNum + index}. `
      markerStyled = styleAccent(markerPlain, color)
    } else {
      markerPlain = "• "
      markerStyled = styleAccent(markerPlain, color)
    }

    const markerWidth = displayWidth(markerPlain)
    const contPrefix = " ".repeat(markerWidth)
    const innerWidth = Math.max(4, width - markerWidth)

    // 过滤掉独立的 checkbox token（已在前缀渲染 ☑ / ☐）
    const itemTokens = item.tokens.filter((t) => t.type !== "checkbox")
    const itemLines = renderListItemTokens(itemTokens, innerWidth, color)

    if (itemLines.length === 0) {
      out.push(markerStyled.trimEnd())
      return
    }

    itemLines.forEach((line, lineIdx) => {
      out.push((lineIdx === 0 ? markerStyled : contPrefix) + line)
    })
  })

  return out
}

function renderListItemTokens(
  tokens: readonly Token[],
  width: number,
  color: boolean,
): string[] {
  const out: string[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.type === "space") continue
    if (token.type === "list") {
      // 嵌套子列表紧贴在当前条目下方缩进展示
      out.push(...renderList(token as Tokens.List, width, color))
      continue
    }
    if (token.type === "text") {
      const textTok = token as Tokens.Text
      const inline = textTok.tokens
        ? renderInlineTokens(textTok.tokens, color)
        : decodeHtmlEntities(textTok.text)
      out.push(...wrapStyledParagraph(inline, width))
      continue
    }
    if (token.type === "paragraph") {
      const para = token as Tokens.Paragraph
      if (out.length > 0 && out.at(-1) !== "") out.push("")
      out.push(...wrapStyledParagraph(renderInlineTokens(para.tokens, color), width))
      continue
    }
    const blockLines = renderBlockTokens([token], width, color)
    if (blockLines.length > 0) {
      if (out.length > 0 && out.at(-1) !== "") out.push("")
      out.push(...blockLines)
    }
  }
  return out
}

function renderTable(
  table: Tokens.Table,
  width: number,
  color: boolean,
): string[] {
  const colCount = Math.max(
    table.header.length,
    ...table.rows.map((row) => row.length),
  )
  if (colCount === 0) return []

  const headerCells = Array.from({ length: colCount }, (_, c) => {
    const cell = table.header[c]
    return cell ? renderInlineTokens(cell.tokens, color) : ""
  })
  const bodyRows = table.rows.map((row) =>
    Array.from({ length: colCount }, (_, c) => {
      const cell = row[c]
      return cell ? renderInlineTokens(cell.tokens, color) : ""
    }),
  )

  const naturalWidths = Array.from({ length: colCount }, (_, c) => {
    let maxW = Math.max(1, visibleWidth(headerCells[c] ?? ""))
    for (const row of bodyRows) {
      const w = visibleWidth(row[c] ?? "")
      if (w > maxW) maxW = w
    }
    return maxW
  })

  // 边框与左右留白总占用：3 * colCount + 1（形如 │ col1 │ col2 │）
  const chromeWidth = colCount * 3 + 1
  const availForCells = Math.max(colCount * 2, width - chromeWidth)
  const colWidths = fitColumnWidths(naturalWidths, availForCells)

  const hBorder = (left: string, mid: string, right: string) =>
    styleBorder(
      left + colWidths.map((w) => "─".repeat(w + 2)).join(mid) + right,
      color,
    )
  const vSep = styleBorder("│", color)

  const renderRow = (cells: readonly string[], isHeader: boolean): string[] => {
    const wrappedCells = cells.map((cell, c) =>
      wrapLine(cell, Math.max(1, colWidths[c]!)),
    )
    const rowHeight = Math.max(1, ...wrappedCells.map((lines) => lines.length))
    const visualRows: string[] = []
    for (let r = 0; r < rowHeight; r += 1) {
      const parts = colWidths.map((colW, c) => {
        const rawCellLine = wrappedCells[c]?.[r] ?? ""
        const styled = isHeader ? styleBold(rawCellLine, color) : rawCellLine
        const aligned = alignCell(styled, colW, table.align[c] ?? null)
        return ` ${aligned} `
      })
      visualRows.push(vSep + parts.join(vSep) + vSep)
    }
    return visualRows
  }

  const out: string[] = []
  out.push(hBorder("╭", "┬", "╮"))
  out.push(...renderRow(headerCells, true))
  out.push(hBorder("├", "┼", "┤"))
  for (const row of bodyRows) {
    out.push(...renderRow(row, false))
  }
  out.push(hBorder("╰", "┴", "╯"))
  return out
}

function fitColumnWidths(natural: readonly number[], budget: number): number[] {
  const widths = [...natural]
  let total = widths.reduce((sum, w) => sum + w, 0)
  while (total > budget) {
    let widestIdx = 0
    for (let i = 1; i < widths.length; i += 1) {
      if (widths[i]! > widths[widestIdx]!) widestIdx = i
    }
    if (widths[widestIdx]! <= 3) break
    widths[widestIdx] = widths[widestIdx]! - 1
    total -= 1
  }
  return widths
}

function alignCell(
  styledText: string,
  targetWidth: number,
  align: "left" | "center" | "right" | null,
): string {
  const w = visibleWidth(styledText)
  const pad = Math.max(0, targetWidth - w)
  if (pad === 0) return styledText
  if (align === "right") return " ".repeat(pad) + styledText
  if (align === "center") {
    const leftPad = Math.floor(pad / 2)
    return " ".repeat(leftPad) + styledText + " ".repeat(pad - leftPad)
  }
  return styledText + " ".repeat(pad)
}

function renderInlineTokens(tokens: readonly Token[], color: boolean): string {
  let out = ""
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const textTok = token as Tokens.Text
        out += textTok.tokens
          ? renderInlineTokens(textTok.tokens, color)
          : decodeHtmlEntities(textTok.text)
        break
      }

      case "escape": {
        const esc = token as Tokens.Escape
        out += decodeHtmlEntities(esc.text)
        break
      }

      case "codespan": {
        const span = token as Tokens.Codespan
        out += styleInlineCode(decodeHtmlEntities(span.text), color)
        break
      }

      case "strong": {
        const strong = token as Tokens.Strong
        out += styleBold(renderInlineTokens(strong.tokens, color), color)
        break
      }

      case "em": {
        const em = token as Tokens.Em
        out += styleItalic(renderInlineTokens(em.tokens, color), color)
        break
      }

      case "del": {
        const del = token as Tokens.Del
        out += styleStrike(renderInlineTokens(del.tokens, color), color)
        break
      }

      case "link": {
        const link = token as Tokens.Link
        const label = renderInlineTokens(link.tokens, color) || link.text
        out += styleLink(label, link.href, color)
        break
      }

      case "image": {
        const img = token as Tokens.Image
        const alt = decodeHtmlEntities(img.text || "image")
        out += styleLink(`[img: ${alt}]`, img.href, color)
        break
      }

      case "br":
        out += "\n"
        break

      case "html": {
        const html = token as Tokens.HTML
        out += decodeHtmlEntities(html.text)
        break
      }

      default:
        if ("tokens" in token && Array.isArray(token.tokens)) {
          out += renderInlineTokens(token.tokens as Token[], color)
        } else {
          out += decodeHtmlEntities(token.raw)
        }
        break
    }
  }
  return out
}

function wrapStyledParagraph(styledText: string, width: number): string[] {
  return styledText.split("\n").flatMap((line) => wrapLine(line, width))
}

function visibleWidth(styledText: string): number {
  return displayWidth(styledText.replace(ANSI_SGR_RE, ""))
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
}

function styleInlineCode(code: string, color: boolean): string {
  if (!color) return code
  // 柔和深蓝灰胶囊底色 (#282e38) + 清透冰蓝代码字 (#82c0eb)
  return `\x1b[48;2;40;46;56m\x1b[38;2;130;192;235m${code}\x1b[0m`
}

function styleBold(inner: string, color: boolean): string {
  if (!color) return inner
  return `\x1b[1m\x1b[38;2;245;247;250m${inner}\x1b[0m`
}

function styleItalic(inner: string, color: boolean): string {
  if (!color) return inner
  return `\x1b[3m${inner}\x1b[0m`
}

function styleStrike(inner: string, color: boolean): string {
  if (!color) return inner
  return `\x1b[9m\x1b[38;2;130;137;150m${inner}\x1b[0m`
}

function styleHeading(line: string, level: number, color: boolean): string {
  if (!color) return line
  return level <= 2
    ? `\x1b[1m\x1b[38;2;108;180;238m${line}\x1b[0m`
    : `\x1b[1m\x1b[38;2;240;244;248m${line}\x1b[0m`
}

function styleBorder(text: string, color: boolean): string {
  return color ? `\x1b[38;2;75;83;98m${text}\x1b[0m` : text
}

function styleDim(text: string, color: boolean): string {
  return color ? `\x1b[38;2;112;120;133m${text}\x1b[0m` : text
}

function styleCodeBody(text: string, color: boolean): string {
  return color ? `\x1b[38;2;216;222;233m${text}\x1b[0m` : text
}

function styleCodeComment(text: string, color: boolean): string {
  return color ? `\x1b[38;2;118;127;143m${text}\x1b[0m` : text
}

function styleAccent(text: string, color: boolean): string {
  return color ? `\x1b[38;2;94;168;229m${text}\x1b[0m` : text
}

function styleQuoteText(text: string, color: boolean): string {
  return color ? `\x1b[38;2;166;174;188m${text}\x1b[0m` : text
}

function styleTaskChecked(text: string, color: boolean): string {
  return color ? `\x1b[38;2;102;180;126m${text}\x1b[0m` : text
}

function styleTaskUnchecked(text: string, color: boolean): string {
  return color ? `\x1b[38;2;139;146;156m${text}\x1b[0m` : text
}

function styleLink(label: string, url: string, color: boolean): string {
  const plainLabel = label.replace(ANSI_SGR_RE, "")
  if (!color) return plainLabel === url ? url : `${label} (${url})`
  const styledLabel = `\x1b[4m\x1b[38;2;94;168;229m${label}\x1b[0m`
  if (plainLabel === url) return styledLabel
  return `${styledLabel} \x1b[38;2;112;120;133m(${url})\x1b[0m`
}
