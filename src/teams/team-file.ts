
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * 团队配置在磁盘上的形态，落在 <teamsBaseDir>/<slug>/config.json。
 *
 * 内存里的 Member 挂着 mailbox、cancel 回调和 conversation，这些都没法序列化，
 * 所以落盘的是这份纯元信息的结构，两边靠成员名字对应。
 *
 * 这份文件解决的是跨进程和跨重启：窗格队员是独立进程，起来之后要知道自己在哪个团队、
 * 队友都有谁；用户重启 alptoudo 之后也得能接着用之前的团队。
 */
export interface TeamFile {
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  members: TeamMemberEntry[];
}

/**
 * 单个成员的元信息。isActive 用可选字段保住三态语义：
 * 缺省表示刚注册还没开工，true 表示在跑，false 表示已空闲。
 */
export interface TeamMemberEntry {
  agentId: string;
  name: string;
  agentType?: string;
  model?: string;
  joinedAt: number;
  worktreePath?: string;
  backendType?: string;
  isActive?: boolean;
}

/**
 * 所有团队目录的根。放在用户主目录而不是项目目录下，因为窗格队员是独立进程、
 * 工作目录可能被 worktree 换掉，用主目录才能保证队员进程和 Lead 找到同一份团队配置。
 */
export function teamsBaseDir(): string {
  return join(homedir(), ".alptoudo", "teams");
}

/**
 * 把团队名压成可以直接当目录名的形式，非字母数字一律换成连字符再转小写。
 * 团队名是 LLM 起的，可能带空格、中文和标点，不处理会在不同文件系统上炸出各种问题。
 */
export function sanitizeTeamName(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
}

export function teamDir(name: string): string {
  return join(teamsBaseDir(), sanitizeTeamName(name));
}

export function teamConfigPath(name: string): string {
  return join(teamDir(name), "config.json");
}

/**
 * 读取团队配置。文件不存在返回 null，让调用方按「没有这个团队」处理，
 * 而不是当成异常往上抛。
 */
export function readTeamFile(name: string): TeamFile | null {
  const path = teamConfigPath(name);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as TeamFile;
  } catch {
    return null;
  }
}

/**
 * 写入团队配置，目录不存在会一并创建。写失败只是让跨进程和跨重启失效，
 * 不影响内存里的团队继续工作，所以这里不往上抛。
 */
export function writeTeamFile(name: string, file: TeamFile): void {
  try {
    const path = teamConfigPath(name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(file, null, 2), "utf-8");
  } catch {
    // best-effort
  }
}
