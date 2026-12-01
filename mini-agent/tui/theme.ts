export type TuiTheme = {
  assistant: (text: string) => string
  tool: (text: string) => string
  result: (text: string) => string
  success: (text: string) => string
  error: (text: string) => string
  warning: (text: string) => string
  muted: (text: string) => string
  selected: (text: string) => string
}

/** 创建终端颜色主题；关闭颜色时返回原文本。 */
export function createTuiTheme(color: boolean): TuiTheme {
  const paint = (code: number, text: string) =>
    color
      ? `\x1b[${code}m${text}\x1b[39m`
      : text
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
  }
}
