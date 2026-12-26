
import { writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ToolResultBlock } from "../conversation/conversation.js";

// 单条消息内所有工具结果的聚合上限。单条结果的大小由 agent 里的
// MAX_OUTPUT_CHARS 把关，这里管的是聚合——一轮并行调多个工具时，每条都
// 没超单条阈值，加起来却能撑爆上下文，这是单条阈值管不到的场景。
const MESSAGE_AGGREGATE_LIMIT = 200000;

function spillDir(workDir: string, sessionId: string): string {
  const id = sessionId || "default";
  return join(workDir, ".alptoudo", "sessions", id, "tool-results");
}

// 落盘工具结果全文。tool_use_id 每次调用唯一且内容确定，文件已存在时
// 直接复用，不重复写。
function writeSpill(workDir: string, sessionId: string, toolUseId: string, content: string): string {
  const dir = spillDir(workDir, sessionId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, toolUseId + ".txt");
  try {
    writeFileSync(path, content, { encoding: "utf-8", flag: "wx" });
  } catch (e: any) {
    if (e.code !== "EEXIST") throw e;
  }
  return path;
}

const PREVIEW_CHARS = 2000;

// 构造存盘替换文本，包含前 2KB 预览。相同输入产出逐字节相同的字符串，
// 替换文本进入对话历史后不再改动。
function buildSpillPreview(content: string, spillPath: string): string {
  const sizeKB = Math.floor(content.length / 1024);
  const preview = content.slice(0, PREVIEW_CHARS);
  const hasMore = content.length > PREVIEW_CHARS;
  let msg = `<persisted-output>\n`;
  msg += `输出太大（${sizeKB}KB），完整内容已保存到：\n${spillPath}\n\n`;
  msg += `预览（前 2KB）：\n${preview}`;
  if (hasMore) msg += '\n...';
  msg += '\n</persisted-output>';
  return msg;
}

/**
 * 判断一次工具调用是不是在读回溢写目录下的文件。这类结果不做溢写：
 * 把模型刚读回来的内容再写盘换成预览，模型就永远看不到全文，还会在
 * 「读回、溢写」之间打转。
 */
export function isSpillReadback(
  toolName: string,
  args: Record<string, unknown> | undefined,
  workDir: string,
  sessionId: string
): boolean {
  if (toolName !== "ReadFile" || !args) return false;
  const raw = args.file_path;
  if (typeof raw !== "string" || !raw) return false;
  return resolve(raw).startsWith(resolve(spillDir(workDir, sessionId)));
}

/**
 * applyBudget 在一轮工具结果进入对话历史之前执行聚合预算：整批结果的
 * 总字符数超过 MESSAGE_AGGREGATE_LIMIT 时，从最大的开始逐条溢写到磁盘、
 * 就地替换成预览，直到总量回到限额内。消息进历史前处理完，历史里的内容
 * 自此不再改动，Prompt Cache 前缀天然稳定。
 *
 * exemptIds 里的 tool_use_id 不参与溢写：溢写文件的回读结果（再溢写
 * 模型就永远看不到全文），以及本轮已经单条溢写过的结果。全是豁免项时
 * 接受超额。
 */
export function applyBudget(
  toolResults: ToolResultBlock[],
  workDir: string,
  sessionId: string,
  exemptIds?: Set<string>
): void {
  let total = toolResults.reduce((sum, r) => sum + r.content.length, 0);
  if (total <= MESSAGE_AGGREGATE_LIMIT) return;

  // 按内容长度降序挑选：先溢写最大的，回到限额内需要动的条数最少。
  const sorted = [...toolResults].sort(
    (a, b) => b.content.length - a.content.length
  );
  for (const r of sorted) {
    if (total <= MESSAGE_AGGREGATE_LIMIT) break;
    if (exemptIds?.has(r.toolUseId)) continue;
    if (r.content.length <= PREVIEW_CHARS) {
      // 比预览还短的结果，溢写换不回空间
      continue;
    }
    let spillPath: string;
    try {
      spillPath = writeSpill(workDir, sessionId, r.toolUseId, r.content);
    } catch {
      // 写盘失败就保留原文。消息随即定型进历史，不会再有重试
      continue;
    }
    const replacement = buildSpillPreview(r.content, spillPath);
    total -= r.content.length - replacement.length;
    r.content = replacement;
  }
}

/**
 * 将超大工具输出溢写到磁盘，返回预览文本。写盘失败时原样返回内容。
 * 供 agent.ts 在工具结果入对话历史时调用，替代直接截断。
 */
export function persistLargeResult(
  workDir: string,
  sessionId: string,
  toolUseId: string,
  content: string,
): string {
  let path: string;
  try {
    path = writeSpill(workDir, sessionId, toolUseId, content);
  } catch {
    return content;
  }
  return buildSpillPreview(content, path);
}
