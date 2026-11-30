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
