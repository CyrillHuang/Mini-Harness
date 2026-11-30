/** 共享终端宽字符计算、折行与 UTF-16 代理对安全光标移动原语。 */

export function isCombining(codePoint: number): boolean {
  return (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0x1ab0 && codePoint <= 0x1aff)
    || (codePoint >= 0x1dc0 && codePoint <= 0x1dff)
    || (codePoint >= 0x20d0 && codePoint <= 0x20ff)
    || (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
}

export function isWide(codePoint: number): boolean {
  return codePoint >= 0x1100 && (
    codePoint <= 0x115f
    || codePoint === 0x2329
    || codePoint === 0x232a
    || (codePoint >= 0x2e80 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe10 && codePoint <= 0xfe19)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x1f300 && codePoint <= 0x1faff)
  )
}

export function displayWidth(text: string): number {
  let width = 0
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0
    if (isCombining(codePoint) || codePoint === 0) continue
    width += isWide(codePoint) ? 2 : 1
  }
  return width
}

export function fitDisplayWidth(text: string, width: number): string {
  const target = Math.max(0, width)
  let result = ""
  let used = 0
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0
    const charWidth = isCombining(codePoint) || codePoint === 0
      ? 0
      : (isWide(codePoint) ? 2 : 1)
    if (used + charWidth > target) break
    result += char
    used += charWidth
  }
  return result + " ".repeat(target - used)
}

/** 按终端显示宽度折行，保留 ANSI 样式并在每行尾部复位。 */
export function wrapLine(text: string, maxWidth: number): string[] {
  const lines: string[] = []
  let current = ""
  let width = 0
  let style = ""

  for (let index = 0; index < text.length;) {
    if (text[index] === "\x1b") {
      const match = /^\x1b\[[0-9;]*m/.exec(text.slice(index))
      if (match) {
        current += match[0]
        style = match[0] === "\x1b[0m" ? "" : style + match[0]
        index += match[0].length
        continue
      }
    }

    const codePoint = text.codePointAt(index) ?? 0
    const char = String.fromCodePoint(codePoint)
    const charWidth = isCombining(codePoint) ? 0 : (isWide(codePoint) ? 2 : 1)
    if (current && width + charWidth > maxWidth) {
      lines.push(style ? current + "\x1b[0m" : current)
      current = style + char
      width = charWidth
    } else {
      current += char
      width += charWidth
    }
    index += char.length
  }

  if (current || lines.length === 0) lines.push(current)
  return lines
}

/** 正确处理 UTF-16 代理对（Emoji/生僻字）的左移。 */
export function moveCursorLeft(text: string, cursor: number): number {
  if (cursor <= 0) return 0
  const prevUnit = text.charCodeAt(cursor - 1)
  if (
    cursor >= 2 &&
    prevUnit >= 0xdc00 &&
    prevUnit <= 0xdfff
  ) {
    const highUnit = text.charCodeAt(cursor - 2)
    if (highUnit >= 0xd800 && highUnit <= 0xdbff) {
      return cursor - 2
    }
  }
  return cursor - 1
}

/** 正确处理 UTF-16 代理对的右移。 */
export function moveCursorRight(text: string, cursor: number): number {
  if (cursor >= text.length) return text.length
  const codePoint = text.codePointAt(cursor)
  return cursor + (codePoint !== undefined && codePoint > 0xffff ? 2 : 1)
}

/** 判断输入文本是否全为可打印字符（支持中文与 Unicode，过滤控制符）。 */
export function isPrintableText(text: string): boolean {
  if (!text) return false
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0
    if (codePoint < 0x20 || codePoint === 0x7f) return false
  }
  return true
}

/** 识别 SGR / X10 终端鼠标转义序列，避免误吞普通粘贴文本。 */
export function isMouseSequence(text: string | undefined, sequence?: string): boolean {
  if (sequence?.includes("\x1b[<") || sequence?.includes("\x1b[M")) return true
  if (!text) return false
  if (text.includes("\x1b[<") || text.includes("\x1b[M")) return true
  return /^\d+;\d+;\d+[Mm]$/.test(text)
}

export type KeypressInfo = {
  name?: string
  ctrl?: boolean
  shift?: boolean
  meta?: boolean
  sequence?: string
  code?: string
}

/**
 * 重组被 Node readline 截断的扩展 CSI 转义序列（如 \x1b[13;2;0u、\x1b[13;2:0u、\x1b[27;2;13~、SGR 鼠标序列）。
 * Node 内置 readline 遇到第二个 ';' 或 ':' 会提前切分，导致尾部的 "0u"、"13~" 泄漏进输入框。
 */
export class CsiReassembler {
  private pending = ""

  feed(
    text: string | undefined,
    key: KeypressInfo,
  ): { text: string | undefined; key: KeypressInfo } | undefined {
    const seq = key.sequence ?? text ?? ""

    if (this.pending) {
      if (/^[0-9;:<>?=]+$/.test(seq) && this.pending.length + seq.length <= 64) {
        this.pending += seq
        return undefined
      }
      if (/^[\x40-\x7e]$/.test(seq)) {
        const full = this.pending + seq
        this.pending = ""
        return { text: undefined, key: { sequence: full, name: undefined } }
      }
      // 非法中断时重置缓冲，继续正常处理当前按键，避免卡死。
      this.pending = ""
    }

    if (/^\x1b\[[0-9;:<>?=]+$/.test(seq)) {
      this.pending = seq
      return undefined
    }

    return { text, key }
  }

  reset(): void {
    this.pending = ""
  }
}

/**
 * 统一解析普通按键、Kitty 键盘协议（CSI u）与 xterm modifyOtherKeys（CSI 27;mod;code~）。
 * 返回 undefined 表示应忽略该事件（例如 Kitty key-release 事件）。
 */
export function normalizeKeypress(
  text: string | undefined,
  key: KeypressInfo,
): { text: string | undefined; key: KeypressInfo } | undefined {
  const seq = key.sequence ?? text ?? ""

  // 1. Kitty CSI u: \x1b[<codepoint>(:<alt>)* (;<mod>(:<eventType>)?)? (;<text>)? u
  const csiU = /^\x1b\[(\d+)(?::\d+)*(?:;(\d+)(?::(\d+))?)?(?:;[\d:]*)?u$/.exec(seq)
  if (csiU) {
    const code = Number(csiU[1])
    const mod = (csiU[2] ? Number(csiU[2]) : 1) - 1
    const eventType = csiU[3] ? Number(csiU[3]) : undefined
    // 忽略 Kitty key-release (3) 事件，防止松开按键重复触发。
    if (eventType === 3) return undefined
    return decodeCodepointKey(code, mod, key, seq)
  }

  // 2. xterm modifyOtherKeys: \x1b[27;<mod>;<code>~
  const modOther = /^\x1b\[27;(\d+);(\d+)~$/.exec(seq)
  if (modOther) {
    const mod = Number(modOther[1]) - 1
    const code = Number(modOther[2])
    return decodeCodepointKey(code, mod, key, seq)
  }

  // 3. 忽略未知的完整 CSI 响应/私有序列（如 \x1b[?0u），避免把内部序列漏进输入框。
  if (/^\x1b\[[0-9;:<>?=]*[\x40-\x7e]$/.test(seq) && !key.name) {
    return undefined
  }

  return { text, key }
}

function decodeCodepointKey(
  code: number,
  mod: number,
  key: KeypressInfo,
  seq: string,
): { text: string | undefined; key: KeypressInfo } {
  const shift = Boolean(mod & 1)
  const meta = Boolean(mod & 2)
  const ctrl = Boolean(mod & 4)

  if (code === 13) {
    return { text: undefined, key: { ...key, name: "return", shift, meta, ctrl, sequence: seq } }
  }
  if (code === 9) {
    return { text: undefined, key: { ...key, name: "tab", shift, meta, ctrl, sequence: seq } }
  }
  if (code === 27) {
    return { text: undefined, key: { ...key, name: "escape", shift, meta, ctrl, sequence: seq } }
  }
  if (code === 127 || code === 8) {
    return { text: undefined, key: { ...key, name: "backspace", shift, meta, ctrl, sequence: seq } }
  }
  if (code === 32 && !ctrl && !meta) {
    return { text: " ", key: { ...key, name: "space", shift, meta, ctrl, sequence: seq } }
  }
  if (code >= 97 && code <= 122) {
    const ch = String.fromCharCode(code)
    return {
      text: ctrl || meta ? undefined : (shift ? ch.toUpperCase() : ch),
      key: { ...key, name: ch, shift, meta, ctrl, sequence: seq },
    }
  }
  if (code >= 65 && code <= 90) {
    const ch = String.fromCharCode(code)
    return {
      text: ctrl || meta ? undefined : ch,
      key: { ...key, name: ch.toLowerCase(), shift: true, meta, ctrl, sequence: seq },
    }
  }
  // 排除 Unicode 私用区（Kitty 功能键如 57344..63743），避免修饰键漏出乱码字符。
  const isPrivateUse = code >= 0xe000 && code <= 0xf8ff
  if (code >= 32 && code <= 0x10ffff && !isPrivateUse && !ctrl && !meta) {
    const ch = String.fromCodePoint(code)
    return { text: ch, key: { ...key, name: ch, shift, meta, ctrl, sequence: seq } }
  }
  return { text: undefined, key: { ...key, shift, meta, ctrl, sequence: seq } }
}

/** 判断按键是否表示“在输入框插入换行”（Shift+Enter / Alt+Enter / LF）。 */
export function isNewlineKey(key: KeypressInfo): boolean {
  if (key.name === "return" && (key.shift || key.meta)) return true
  if (key.name === "enter" && key.sequence === "\n") return true
  return false
}

export type InputLayout = Readonly<{
  lines: string[]
  cursorRow: number
  cursorCol: number
}>

/**
 * 按终端宽度与显式换行符精确排布多行输入框，并计算 1-based 光标列号和可视行号。
 * 每行内容宽度严格 <= columns - 1，避免终端自动软折行导致光标与 IME 候选框错位。
 */
export function layoutInputLines(
  input: string,
  cursor: number,
  columns: number,
  maxVisibleRows = 8,
  prompt = "> ",
  continuation = "  ",
): InputLayout {
  const safeCols = Math.max(4, columns)
  const prefixWidth = Math.max(displayWidth(prompt), displayWidth(continuation))
  const contentWidth = Math.max(1, safeCols - prefixWidth - 1)
  const clampedCursor = Math.max(0, Math.min(cursor, input.length))

  const allLines: string[] = []
  let cursorRow = 0
  let cursorCol = prefixWidth + 1
  let cursorFound = false

  let current = ""
  let currentWidth = 0
  let isFirstVisualLine = true

  const flushLine = () => {
    const prefix = isFirstVisualLine ? prompt : continuation
    allLines.push(prefix + current)
    isFirstVisualLine = false
    current = ""
    currentWidth = 0
  }

  for (let index = 0; index < input.length;) {
    const codePoint = input.codePointAt(index) ?? 0
    const char = String.fromCodePoint(codePoint)

    if (char === "\n") {
      if (index === clampedCursor) {
        cursorRow = allLines.length
        cursorCol = Math.min(safeCols, prefixWidth + currentWidth + 1)
        cursorFound = true
      }
      flushLine()
      index += 1
      continue
    }

    const charWidth = isCombining(codePoint) || codePoint === 0
      ? 0
      : (isWide(codePoint) ? 2 : 1)

    if (current.length > 0 && currentWidth + charWidth > contentWidth) {
      flushLine()
    }

    if (index === clampedCursor) {
      cursorRow = allLines.length
      cursorCol = Math.min(safeCols, prefixWidth + currentWidth + 1)
      cursorFound = true
    }

    current += char
    currentWidth += charWidth
    index += char.length
  }

  if (!cursorFound) {
    cursorRow = allLines.length
    cursorCol = Math.min(safeCols, prefixWidth + currentWidth + 1)
  }
  flushLine()

  const limit = Math.max(1, maxVisibleRows)
  if (allLines.length <= limit) {
    return { lines: allLines, cursorRow, cursorCol }
  }

  const startRow = Math.max(0, Math.min(cursorRow - limit + 1, allLines.length - limit))
  return {
    lines: allLines.slice(startRow, startRow + limit),
    cursorRow: cursorRow - startRow,
    cursorCol,
  }
}

/**
 * 无闪烁整帧刷新：
 * - 用 DEC Synchronized Output (\x1b[?2026h / l) 缓冲整帧一次性上屏；
 * - 用 \x1b[H 回到左上角逐行覆盖 + 行尾 \x1b[K 清除残留 + 末尾 \x1b[J 清空余行，
 *   避免使用 \x1b[2J 先清黑再重绘导致的闪烁。
 */
export function writeFrame(
  write: (text: string) => void,
  lines: readonly string[],
  cursorControl: string,
): void {
  const body = lines.map((line) => line + "\x1b[K").join("\n")
  write(`\x1b[?2026h\x1b[?25l\x1b[H${body}\x1b[J${cursorControl}\x1b[?2026l`)
}
