export type DiffSpanPart = Readonly<{
  text: string
  changed: boolean
}>

export type TuiTheme = {
  assistant: (text: string) => string
  tool: (text: string) => string
  result: (text: string) => string
  success: (text: string) => string
  error: (text: string) => string
  warning: (text: string) => string
  muted: (text: string) => string
  selected: (text: string) => string
  diffRemove: (text: string) => string
  diffAdd: (text: string) => string
  diffRemoveRow: (gutter: string, parts: readonly DiffSpanPart[], trailingPad: string) => string
  diffAddRow: (gutter: string, parts: readonly DiffSpanPart[], trailingPad: string) => string
}

/** 创建终端颜色主题；关闭颜色时返回原文本。 */
export function createTuiTheme(color: boolean): TuiTheme {
  const paint = (code: number, text: string) =>
    color
      ? `\x1b[${code}m${text}\x1b[39m`
      : text

  // DSH 风格柔和低饱和 TrueColor Diff 色板：
  // - 删除行底色 #362b2c (54,43,44)，变更词前景 #ce727e (206,114,126)
  // - 新增行底色 #2b352c (43,53,44)，变更词前景 #66b47e (102,180,126)
  // - 行内未改动上下文前景 #c7cfd7 (199,207,215)，行号符号 #8b929c (139,146,156)
  const renderDiffRow = (
    bgRgb: string,
    accentRgb: string,
    gutter: string,
    parts: readonly DiffSpanPart[],
    trailingPad: string,
  ): string => {
    if (!color) {
      return gutter + parts.map((p) => p.text).join("") + trailingPad
    }
    const bg = `\x1b[48;2;${bgRgb}m`
    const gutterFg = "\x1b[38;2;139;146;156m"
    const accentFg = `\x1b[38;2;${accentRgb}m`
    const unchangedFg = "\x1b[38;2;199;207;215m"
    let body = `${bg}${gutterFg}${gutter}`
    for (const part of parts) {
      if (!part.text) continue
      body += `${part.changed ? accentFg : unchangedFg}${part.text}`
    }
    body += `${trailingPad}\x1b[39m\x1b[49m`
    return body
  }

  return {
    assistant: (text) => paint(36, text),
    tool: (text) => paint(35, text),
    result: (text) => paint(90, text),
    success: (text) => paint(32, text),
    error: (text) => paint(31, text),
    warning: (text) => paint(33, text),
    muted: (text) => paint(90, text),
    // 使用柔和的浅暗灰背景（ANSI 256色 238），在深色终端下不刺眼且文字清晰可读。
    selected: (text) => color
      ? `\x1b[48;5;238m${text}\x1b[49m`
      : text,
    diffRemove: (text) =>
      color ? `\x1b[48;2;54;43;44m\x1b[38;2;206;114;126m${text}\x1b[39m\x1b[49m` : text,
    diffAdd: (text) =>
      color ? `\x1b[48;2;43;53;44m\x1b[38;2;102;180;126m${text}\x1b[39m\x1b[49m` : text,
    diffRemoveRow: (gutter, parts, trailingPad) =>
      renderDiffRow("54;43;44", "206;114;126", gutter, parts, trailingPad),
    diffAddRow: (gutter, parts, trailingPad) =>
      renderDiffRow("43;53;44", "102;180;126", gutter, parts, trailingPad),
  }
}
