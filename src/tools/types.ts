
export type ToolCategory = "read" | "write" | "command";

export interface ToolResult {
  output: string;
  isError: boolean;
}

export interface ToolContext {
  workDir: string;
  abortSignal?: AbortSignal;
  fileHistory?: import("../filehistory/filehistory.js").FileHistory;
  fileStateCache?: import("./file-state-cache.js").FileStateCache;
}

export interface Tool {
  name: string;
  description: string;
  category: ToolCategory;

  /**
   * 要不要延迟加载。延迟的工具不出现在初始 tool list 里，
   * 模型得先用 ToolSearch 把 schema 捞出来才能调。
   *
   * 只有 MCP 工具设成 true。MCP 是按项目配的，一个服务器动辄几十个工具，
   * schema 又长，全塞进初始 tool list 会把上下文占掉一大块，而且大部分工具
   * 这次会话根本用不上。内建工具是固定的那几十个，数量可控，藏起来只会让
   * 模型多绕一次 ToolSearch，所以一律不延迟，直接给全量 schema。
   */
  deferred?: boolean;

  schema(): Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".next",
  ".nuxt",
  "dist",
  "build",
  ".alptoudo",
  ".claude",
  "vendor",
  ".venv",
  "venv",
]);

export function intArg(
  args: Record<string, unknown>,
  key: string,
  fallback: number
): number {
  const v = args[key];
  if (typeof v === "number") return Math.floor(v);
  if (typeof v === "string") {
    const n = parseInt(v, 10);
    return isNaN(n) ? fallback : n;
  }
  return fallback;
}

export function strArg(
  args: Record<string, unknown>,
  key: string,
  fallback = ""
): string {
  const v = args[key];
  if (typeof v === "string") return v;
  return fallback;
}

export function boolArg(
  args: Record<string, unknown>,
  key: string,
  fallback = false
): boolean {
  const v = args[key];
  if (typeof v === "boolean") return v;
  return fallback;
}
