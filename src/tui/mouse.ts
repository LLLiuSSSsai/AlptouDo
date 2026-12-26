
/**
 * SGR 鼠标追踪。
 *
 * 终端在 alt-screen 下没有回滚区，默认会把滚轮事件翻译成 ↑/↓ 方向键发给程序，
 * 于是滚轮会误触输入框的「历史输入」。开启 SGR 鼠标追踪后，滚轮改以鼠标转义序列
 * 上报，方向键回归键盘本职，滚动由应用自己接管。
 *
 * 1000：上报按键类事件（含滚轮）；1006：用 SGR 扩展格式，坐标不受 223 列限制。
 */
const ENABLE = "\x1b[?1000h\x1b[?1006h";
const DISABLE = "\x1b[?1000l\x1b[?1006l";

export function enableMouseTracking(stdout: NodeJS.WriteStream): void {
  stdout.write(ENABLE);
}

export function disableMouseTracking(stdout: NodeJS.WriteStream): void {
  stdout.write(DISABLE);
}

/**
 * Ink 把 SGR 鼠标序列的前导 ESC 吃掉后，useInput 收到的形如 `[<64;10;20M`。
 * 这类输入不能进输入框，必须先识别出来拦掉。
 */
export const MOUSE_SEQUENCE_RE = /^\[<\d+;\d+;\d+[Mm]$/;

export function isMouseSequence(input: string): boolean {
  return MOUSE_SEQUENCE_RE.test(input);
}

export type WheelDirection = "up" | "down";

/**
 * 从鼠标序列里解出滚轮方向：按钮码 64 为上滚、65 为下滚，其余（点击、拖拽）忽略。
 */
export function parseWheel(input: string): WheelDirection | null {
  const m = /^\[<(\d+);\d+;\d+[Mm]$/.exec(input);
  if (!m) return null;
  const button = Number(m[1]);
  if (button === 64) return "up";
  if (button === 65) return "down";
  return null;
}
