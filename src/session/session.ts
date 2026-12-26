
import { readFileSync, writeFileSync, readdirSync, mkdirSync, statSync, existsSync, unlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// 持久化的会话行。普通消息的 type 留空，压缩边界记录的 type 为 COMPACT_BOUNDARY，
// 其 content 是 CompactBoundaryPayload 的 JSON 序列化（包含摘要和保留的近期尾部消息）。
// 将保留的尾部内联在边界记录中避免了"物理位置"问题：恢复时读取边界即可重建
// [摘要] + 保留消息 + 边界之后追加的消息，无需从边界之前的区域中搜索保留的消息。
export const COMPACT_BOUNDARY = "compact_boundary";

/** 会话过期天数，超过此天数的会话文件将被自动清理 */
const SESSION_EXPIRY_DAYS = 30;

// 磁盘上的工具块字段一律用 snake_case，内存里 conversation 层仍用 camelCase，
// 两者的转换收敛在本文件的 toolUsesToRecords / toRestored 等边界函数里。

/** 落盘形式的工具调用。存的是与协议无关的内部表示而不是某一家厂商的线格式，
 *  因此恢复会话时即使换了 provider 也能还原。 */
export interface ToolUseRecord {
  tool_use_id: string;
  tool_name: string;
  arguments?: Record<string, unknown>;
}

/** 落盘形式的工具结果，与 ToolUseRecord 通过 tool_use_id 配对。 */
export interface ToolResultRecord {
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export interface SessionMessage {
  role: string;
  content: string;
  ts: number;
  type?: string;
  /** 这条消息携带的工具块，为空时不写入文件，旧会话文件照常读取 */
  tool_uses?: ToolUseRecord[];
  tool_results?: ToolResultRecord[];
}

// 压缩发生时原样保留下来的一条近期消息。与 SessionMessage 一样携带工具块，
// 压缩后恢复会话时这段尾巴才不会缺掉工具调用链。
export interface KeptMessage {
  role: string;
  content: string;
  tool_uses?: ToolUseRecord[];
  tool_results?: ToolResultRecord[];
}

/** conversation 层工具块（camelCase）→ 落盘记录（snake_case），空值省略。 */
export function toolUsesToRecords(
  toolUses?: { toolUseId: string; toolName: string; arguments?: Record<string, unknown> }[]
): ToolUseRecord[] {
  return (toolUses ?? []).map((tu) => ({
    tool_use_id: tu.toolUseId,
    tool_name: tu.toolName,
    ...(tu.arguments && Object.keys(tu.arguments).length ? { arguments: tu.arguments } : {}),
  }));
}

export function toolResultsToRecords(
  toolResults?: { toolUseId: string; content: string; isError?: boolean }[]
): ToolResultRecord[] {
  return (toolResults ?? []).map((tr) => ({
    tool_use_id: tr.toolUseId,
    content: tr.content,
    ...(tr.isError ? { is_error: true } : {}),
  }));
}

// Structured payload serialized into a compact_boundary record's `content`.
export interface CompactBoundaryPayload {
  summary: string;
  keep: KeptMessage[];
}

export interface SessionInfo {
  id: string;
  firstMessage: string;
  messageCount: number;
  size: number;
  modTime: Date;
}

function sessionsDir(workDir: string): string {
  return join(workDir, ".alptoudo", "sessions");
}

export function getSessionFilePath(workDir: string, sessionId: string): string {
  return join(sessionsDir(workDir), sessionId + ".jsonl");
}

export function newSessionId(): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(4).toString("hex");
  return `${ts}-${rand}`;
}

export function saveMessage(
  workDir: string,
  sessionId: string,
  msg: SessionMessage
): void {
  const dir = sessionsDir(workDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  const line = JSON.stringify(msg) + "\n";
  writeFileSync(filePath, line, { flag: "a", encoding: "utf-8" });
}

// Append a compaction boundary to the session. The summary and the verbatim
// kept tail are inlined into one COMPACT_BOUNDARY record. This is append-only:
// the pre-boundary original messages stay in the file (they just won't be
// replayed on resume — see rebuildFromSession).
export function saveCompactBoundary(
  workDir: string,
  sessionId: string,
  payload: CompactBoundaryPayload
): void {
  saveMessage(workDir, sessionId, {
    role: "system",
    content: JSON.stringify(payload),
    ts: Math.floor(Date.now() / 1000),
    type: COMPACT_BOUNDARY,
  });
}

export function loadSession(
  workDir: string,
  sessionId: string
): SessionMessage[] {
  const filePath = join(sessionsDir(workDir), `${sessionId}.jsonl`);
  if (!existsSync(filePath)) return [];

  const out: SessionMessage[] = [];
  for (const line of readFileSync(filePath, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line) as SessionMessage;
      if (!m || typeof m.content !== "string") continue;
      // 只带工具结果的消息本身没有文本内容，不能按 content 是否为空来过滤，
      // 否则整条工具往返都会在恢复会话时被丢掉。
      const empty =
        !m.content && !(m.tool_uses?.length ?? 0) && !(m.tool_results?.length ?? 0);
      if (!empty) out.push(m);
    } catch {
      // skip malformed line
    }
  }
  return out;
}

// A message ready to replay on resume. Boundary records expand into the summary
// (as a synthetic user message) followed by their inlined kept tail; ordinary
// records map 1:1. This is the compacted-state reconstruction.
export interface RestoredMessage {
  role: "user" | "assistant";
  content: string;
  // 内存态用 camelCase，与 conversation 层一致；由 snake 落盘记录转换而来
  toolUses?: { toolUseId: string; toolName: string; arguments?: Record<string, unknown> }[];
  toolResults?: { toolUseId: string; content: string; isError?: boolean }[];
}

/** 落盘记录（snake）→ 内存态工具块（camel），供恢复会话时还原调用链。 */
function recordsToCamelUses(recs?: ToolUseRecord[]) {
  return recs?.map((tu) => ({ toolUseId: tu.tool_use_id, toolName: tu.tool_name, arguments: tu.arguments }));
}

function recordsToCamelResults(recs?: ToolResultRecord[]) {
  return recs?.map((tr) => ({ toolUseId: tr.tool_use_id, content: tr.content, isError: tr.is_error }));
}

// Rebuild the conversation to replay on resume, honoring compaction boundaries.
//
//   - If the session contains at least one compact_boundary, take the LAST one
//     and rebuild: [summary as a user message] + its inlined keep tail +
//     every ordinary message appended AFTER that boundary. The original
//     messages before the boundary stay in the file but are NOT replayed —
//     that's the whole point of compaction surviving a resume.
//   - If there is no boundary (old sessions, or never compacted), replay every
//     ordinary message verbatim. Fully backward-compatible.
export function rebuildFromSession(saved: SessionMessage[]): RestoredMessage[] {
  // Find the last boundary record.
  let lastBoundary = -1;
  for (let i = saved.length - 1; i >= 0; i--) {
    if (saved[i].type === COMPACT_BOUNDARY) {
      lastBoundary = i;
      break;
    }
  }

  const out: RestoredMessage[] = [];

  if (lastBoundary >= 0) {
    // Compacted state: summary + inlined keep, then post-boundary appends.
    let payload: CompactBoundaryPayload | null = null;
    try {
      payload = JSON.parse(saved[lastBoundary].content) as CompactBoundaryPayload;
    } catch {
      payload = null;
    }
    if (payload) {
      // The summary stands in for everything before the boundary, replayed as a
      // single user message (mirrors how doCompact rebuilds the live transcript).
      let resumeSummary = "本次会话延续自之前的对话，因上下文空间不足进行了压缩。以下是早期对话的摘要：\n\n" + payload.summary;
      if ((payload.keep ?? []).length > 0) {
        resumeSummary += "\n\n近期消息已原样保留。";
      }
      out.push({ role: "user", content: resumeSummary });
      for (const k of payload.keep ?? []) {
        if (k.role !== "user" && k.role !== "assistant") continue;
        if (!k.content && !k.tool_uses?.length && !k.tool_results?.length) continue;
        out.push({
          role: k.role,
          content: k.content,
          toolUses: recordsToCamelUses(k.tool_uses),
          toolResults: recordsToCamelResults(k.tool_results),
        });
      }
    }
    // Replay ordinary messages appended after the boundary (continuation turns).
    for (let i = lastBoundary + 1; i < saved.length; i++) {
      const m = saved[i];
      if (m.type === COMPACT_BOUNDARY) continue; // defensive; last() already found
      const restored = toRestored(m);
      if (restored) out.push(restored);
    }
    return out;
  }

  // No boundary → full replay (backward compatible).
  for (const m of saved) {
    const restored = toRestored(m);
    if (restored) out.push(restored);
  }
  return out;
}

// 把一条落盘记录还原成可回放的消息，带上它的工具块。
// 只有工具结果的消息没有文本，同样要还原，否则调用链会断。
function toRestored(m: SessionMessage): RestoredMessage | null {
  if (m.role !== "user" && m.role !== "assistant") return null;
  if (!m.content && !m.tool_uses?.length && !m.tool_results?.length) return null;
  return {
    role: m.role,
    content: m.content,
    toolUses: recordsToCamelUses(m.tool_uses),
    toolResults: recordsToCamelResults(m.tool_results),
  };
}

export function listSessions(workDir: string): SessionInfo[] {
  const dir = sessionsDir(workDir);
  if (!existsSync(dir)) return [];

  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  const sessions: SessionInfo[] = [];

  for (const file of files) {
    const filePath = join(dir, file);
    const stat = statSync(filePath);
    const id = file.replace(".jsonl", "");

    let firstMessage = "";
    let messageCount = 0;
    try {
      for (const line of readFileSync(filePath, "utf-8").split("\n")) {
        if (!line.trim()) continue;
        let m: SessionMessage;
        try {
          m = JSON.parse(line) as SessionMessage;
        } catch {
          continue;
        }
        messageCount++;
        // Label the session by its first user message (untruncated role match).
        if (!firstMessage && m.role === "user" && m.content) {
          firstMessage = m.content.slice(0, 100);
        }
      }
    } catch {
      continue;
    }

    sessions.push({
      id,
      firstMessage,
      messageCount,
      size: stat.size,
      modTime: stat.mtime,
    });
  }

  sessions.sort((a, b) => b.modTime.getTime() - a.modTime.getTime());
  return sessions;
}

/**
 * 清理过期会话：删除最后修改时间超过 SESSION_EXPIRY_DAYS 天的 .jsonl 文件。
 * 在 listSessions 或启动时调用，避免会话目录无限膨胀。
 * 删除失败时静默跳过（best-effort）。
 */
export function cleanExpiredSessions(workDir: string): number {
  const dir = sessionsDir(workDir);
  if (!existsSync(dir)) return 0;

  const now = Date.now();
  const expiryMs = SESSION_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  let removed = 0;

  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return 0;
  }

  for (const file of files) {
    const filePath = join(dir, file);
    try {
      const stat = statSync(filePath);
      if (now - stat.mtimeMs > expiryMs) {
        unlinkSync(filePath);
        // 清理对应的 tool_results 目录
        const id = file.replace(".jsonl", "");
        const toolResultsDir = join(workDir, ".alptoudo", "sessions", id, "tool_results");
        try { rmSync(toolResultsDir, { recursive: true, force: true }); } catch {}
        const sessionSubdir = join(workDir, ".alptoudo", "sessions", id);
        try { rmSync(sessionSubdir, { recursive: false }); } catch {}
        removed++;
      }
    } catch {
      // 删除失败时静默跳过
    }
  }
  return removed;
}
