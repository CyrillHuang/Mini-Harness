export type DiffSpanPart = Readonly<{
  text: string
  changed: boolean
}>

export type TuiTheme = {
  readonly color: boolean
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
  dotRunning: (dot: string) => string
  dotSuccess: (dot: string) => string
  dotError: (dot: string) => string
  userLine: (prefix: string, content: string) => string
  border: (text: string) => string
  borderAccent: (text: string) => string
  promptGlyph: (text: string) => string
  inputText: (text: string) => string
  placeholder: (text: string) => string
  keycap: (text: string) => string
  subtle: (text: string) => string
  trackEmpty: (text: string) => string
  pressureLow: (text: string) => string
  pressureWarn: (text: string) => string
  pressureHigh: (text: string) => string
  menuCmd: (text: string) => string
  menuSelectedRow: (bar: string, cmd: string, desc: string, pad: string) => string
}

/** 创建终端颜色主题；关闭颜色时返回原文本。 */
export function createTuiTheme(color: boolean): TuiTheme {
  const paint = (code: number, text: string) =>
    color
      ? `\x1b[${code}m${text}\x1b[39m`
      : text

  const fgRgb = (r: number, g: number, b: number, text: string) =>
    color
      ? `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`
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
    const unchangedFg = "\x1b[38;2;199;207,215m".replace(",", ";")
    let body = `${bg}${gutterFg}${gutter}`
    for (const part of parts) {
      if (!part.text) continue
      body += `${part.changed ? accentFg : unchangedFg}${part.text}`
    }
    body += `${trailingPad}\x1b[39m\x1b[49m`
    return body
  }

  return {
    color,
    assistant: (text) => paint(36, text),
    // 海蓝色 (#5ea8e5)
    tool: (text) => fgRgb(94, 168, 229, text),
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
    dotRunning: (dot) => fgRgb(235, 238, 242, dot),
    dotSuccess: (dot) => fgRgb(102, 180, 126, dot),
    dotError: (dot) => fgRgb(206, 114, 126, dot),
    // 用户消息：淡黄色 (#f2d88b)
    userLine: (prefix, content) => fgRgb(242, 216, 139, `${prefix}${content}`),
    // 对话框与状态栏精致化配色（低对比边框 + 清晰层次）
    border: (text) => fgRgb(68, 75, 89, text),
    borderAccent: (text) => fgRgb(229, 181, 103, text),
    promptGlyph: (text) => fgRgb(242, 216, 139, text),
    inputText: (text) => fgRgb(235, 238, 242, text),
    placeholder: (text) => fgRgb(92, 99, 112, text),
    keycap: (text) => fgRgb(157, 165, 180, text),
    subtle: (text) => fgRgb(112, 120, 133, text),
    trackEmpty: (text) => fgRgb(60, 66, 77, text),
    pressureLow: (text) => fgRgb(102, 180, 126, text),
    pressureWarn: (text) => fgRgb(229, 181, 103, text),
    pressureHigh: (text) => fgRgb(206, 114, 126, text),
    menuCmd: (text) => fgRgb(125, 168, 214, text),
    menuSelectedRow: (bar, cmd, desc, pad) =>
      color
        ? `\x1b[48;2;42;48;59m\x1b[38;2;94;168;229m${bar}${cmd}\x1b[38;2;224;229;237m${desc}${pad}\x1b[39m\x1b[49m`
        : `${bar}${cmd}${desc}${pad}`,
  }
}
