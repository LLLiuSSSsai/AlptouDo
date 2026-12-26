
import { execSync, spawn } from "node:child_process";
import type { TeamMode } from "./team.js";

/**
 * Auto-detect the best backend for running teammates.
 *
 * Auto-detection logic:
 *   - Default to **in-process** so progress tracking works (agent events
 *     flow in the same process and can update the Spinner Tree in real time).
 *   - Only use tmux/iTerm panes when the user explicitly requests it via
 *     config `teammateMode: "tmux"`.
 *
 * In-process teammates share the Node.js event loop but are context-isolated.
 * They communicate via the same file-based mailbox as external teammates.
 */
export function detectBackend(): TeamMode {
  // Windows 护栏：tmux 窗格 spawn 用 pwsh 执行 POSIX 命令会失败，一律进程内。
  if (process.platform === "win32") return "in-process";
  return detectBackendFromEnv();
}

/**
 * 只按环境变量判断，抽出来便于单测（不受运行平台影响）。
 * tmux / iTerm2 会自动给会话内进程设 TMUX / ITERM_SESSION_ID，用户无需配置。
 */
export function detectBackendFromEnv(): TeamMode {
  if (process.env.TMUX) return "tmux";
  if (process.env.ITERM_SESSION_ID) return "iterm";
  return "in-process";
}

export interface SpawnConfig {
  mode: TeamMode;
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

/**
 * 用单引号包裹参数并转义内部单引号，保证含空格 / 特殊字符的参数
 * （例如多词任务 `--task find the bug`）在 shell 里被当作单个参数解析。
 * 纯字母数字及少量安全符号的参数无需包裹，保持命令可读。
 */
function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_/.:=-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** 把命令与参数拼成一条可交给 shell 执行的字符串，逐个做安全转义。 */
function buildShellCommand(config: SpawnConfig): string {
  return [config.command, ...config.args].map(shellQuote).join(" ");
}

export function spawnTeammate(config: SpawnConfig): {
  cancel: () => void;
  paneId?: string;
} {
  switch (config.mode) {
    case "in-process": {
      const child = spawn(config.command, config.args, {
        cwd: config.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...config.env },
      });
      return {
        cancel: () => child.kill("SIGTERM"),
      };
    }

    case "tmux": {
      const sessionName = `alptoudo-${Date.now().toString(36)}`;
      const cmd = buildShellCommand(config);
      try {
        execSync(
          `tmux new-window -t "${sessionName}" -n teammate "${cmd}"`,
          {
            cwd: config.cwd,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
          }
        );
      } catch {
        // 目标会话不存在时新建一个 detached 会话来承载队友窗口
        execSync(
          `tmux new-session -d -s "${sessionName}" -n teammate "${cmd}"`,
          {
            cwd: config.cwd,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
          }
        );
      }
      return {
        cancel: () => {
          try {
            execSync(`tmux kill-session -t "${sessionName}"`, {
              stdio: ["pipe", "pipe", "pipe"],
            });
          } catch {
            // 会话可能已经退出，忽略
          }
        },
        paneId: sessionName,
      };
    }

    case "iterm": {
      // iTerm2（macOS）：用 osascript 驱动 AppleScript 新建标签页运行队友命令。
      // 先 cd 到工作目录，再执行队友启动命令，效果与 tmux 新窗口一致。
      const cmd = buildShellCommand(config);
      const writeText = `cd ${shellQuote(config.cwd)} && ${cmd}`;
      // AppleScript 字符串字面量里需要转义反斜杠和双引号
      const escaped = writeText.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const lines = [
        'tell application "iTerm2"',
        "  tell current window",
        "    create tab with default profile",
        `    tell current session to write text "${escaped}"`,
        "  end tell",
        "end tell",
      ];
      // 每行用 -e 传入并单引号包裹，避免 shell 解析 AppleScript 里的特殊字符
      const eArgs = lines
        .map((l) => `-e '${l.replace(/'/g, `'\\''`)}'`)
        .join(" ");
      execSync(`osascript ${eArgs}`, {
        cwd: config.cwd,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      // iTerm2 标签页由用户关闭；无独立会话句柄可供强杀，cancel 交由邮箱 shutdown 处理
      return {
        cancel: () => {
          /* no-op：外部 iTerm 标签页无程序化句柄，停止走邮箱 shutdown 通知 */
        },
      };
    }

    default:
      throw new Error(`Unknown team mode: ${config.mode}`);
  }
}
