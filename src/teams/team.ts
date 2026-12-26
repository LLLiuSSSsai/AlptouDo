
import { join } from "node:path";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { FileMailbox, type FileMailMessage } from "./file-mailbox.js";
import {
  MSG_PLAN_APPROVAL_RESPONSE,
  MSG_SHUTDOWN_REQUEST,
  approved,
  isShutdownRequest,
  planApprovalRequest,
  shutdownRequest,
  shutdownResponse,
} from "./protocol.js";
import {
  readTeamFile,
  teamDir,
  writeTeamFile,
  type TeamFile,
} from "./team-file.js";
import { detectBackend, spawnTeammate as spawnTeammateProcess } from "./backend.js";
import type { SpawnConfig } from "./backend.js";
import type { TeammateUIState } from "./progress.js";
import { createProgress, recordToolUse, recordTokens } from "./progress.js";
import { randomVerb } from "../tui/verbs.js";
import type { ConversationManager } from "../conversation/conversation.js";
import { saveTranscript } from "./transcript.js";
import { SharedTaskStore } from "./shared-task.js";
import { getNameRegistry } from "./registry.js";
import { getOrCreatePlanPath } from "../planfile/planfile.js";
import type { PermissionChecker } from "../permissions/checker.js";

export type TeamMode = "in-process" | "tmux" | "iterm";

// Callback that receives agent events during execution. The team layer uses
// this to update TeammateUIState without depending on the agent/LLM layer.
export type AgentEventCallback = (event: {
  type: string;
  toolName?: string;
  args?: Record<string, unknown>;
  usage?: { inputTokens: number; outputTokens: number };
  text?: string;
}) => void;

export interface Member {
  name: string;
  active: boolean;
  cancel?: () => void;
  mailbox: FileMailbox;
  uiState?: TeammateUIState;
  /** 可选：队友的对话管理器，设置后退出时会持久化 transcript。 */
  conversation?: ConversationManager;
  /** 可选：tmux/iTerm 后端下队友所在窗格 / 会话标识，供停止时定位。 */
  paneId?: string;
  /** 是否为外部进程队友（tmux/iTerm）；决定停止时是否走邮箱 shutdown。 */
  external?: boolean;
  /** 可选：队友的权限检查器。计划模式靠它判断当前状态，批复通过后就地放开权限。 */
  checker?: PermissionChecker;

  // 以下几个是要落盘的元信息，运行时不参与调度，只在写 config.json
  // 和从磁盘恢复团队时用到。
  agentId?: string;
  agentType?: string;
  model?: string;
  worktreePath?: string;
  joinedAt?: number;
}

// Runs a teammate's task and returns its final output. Injected so the team
// layer stays decoupled from the LLM/agent layer (and is unit-testable).
// The optional onEvent callback lets the team layer observe agent events
// (tool_use, usage) without coupling to the Agent/LLM types directly.
export type RunAgent = (task: string, onEvent?: AgentEventCallback) => Promise<string>;

export class Team {
  name: string;
  mode: TeamMode;
  members = new Map<string, Member>();
  leadMailbox: FileMailbox;
  private mailboxDir: string;
  private workDir: string;

  // 落盘用的团队级元信息
  leadAgentId = "";
  description?: string;
  createdAt = Math.floor(Date.now() / 1000);

  constructor(name: string, mode: TeamMode, workDir: string) {
    this.name = name;
    this.mode = mode;
    this.workDir = workDir;
    // 信箱单独放一层 inboxes，和团队根目录下的 config.json、tasks.json 分开，
    // 成员一多也不会把配置和收件箱混在同一层
    this.mailboxDir = join(teamDir(name), "inboxes");
    mkdirSync(this.mailboxDir, { recursive: true });
    this.leadMailbox = new FileMailbox(this.mailboxDir, "lead");
  }

  addMember(name: string): Member {
    const mailbox = new FileMailbox(this.mailboxDir, name);
    const member: Member = {
      name,
      active: false,
      mailbox,
      agentId: name,
      joinedAt: Math.floor(Date.now() / 1000),
    };
    this.members.set(name, member);
    this.persist();
    return member;
  }

  /**
   * 补齐成员的元信息（agent 类型、模型、worktree 路径）并落盘。
   * spawn 流程拿到这些信息的时机晚于 addMember，所以分成两步写。
   */
  setMemberMeta(
    name: string,
    meta: { agentType?: string; model?: string; worktreePath?: string }
  ): void {
    const member = this.members.get(name);
    if (!member) return;
    member.agentType = meta.agentType;
    member.model = meta.model;
    member.worktreePath = meta.worktreePath;
    this.persist();
  }

  /** 把当前状态导出成可落盘的结构。 */
  snapshot(): TeamFile {
    return {
      name: this.name,
      description: this.description,
      createdAt: this.createdAt,
      leadAgentId: this.leadAgentId,
      members: [...this.members.values()].map((m) => ({
        agentId: m.agentId ?? m.name,
        name: m.name,
        agentType: m.agentType,
        model: m.model,
        joinedAt: m.joinedAt ?? 0,
        worktreePath: m.worktreePath,
        backendType: this.mode,
        isActive: m.active,
      })),
    };
  }

  /**
   * 把当前状态写回磁盘。写失败不影响内存里的团队继续工作，
   * 落盘是为了跨进程和跨重启，不是运行时的必要条件。
   */
  persist(): void {
    writeTeamFile(this.name, this.snapshot());
  }

  // 空闲轮询间隔（毫秒），队友完成一轮后轮询信箱等待新消息
  static readonly IDLE_POLL_INTERVAL_MS = 500;
  // 关机前缀：lead 写入此前缀的消息通知队友退出
  static readonly SHUTDOWN_PREFIX = "[shutdown]";

  /**
   * 启动队友：按团队后端模式分流。
   *   - in-process：在本进程后台跑 agent 主循环（idle-poll-continue）。
   *   - tmux / iterm：拼出队友启动命令，交给后端在新窗格 / 标签页里拉起
   *     一个独立的 alptoudo worker 进程，通过同一份文件邮箱与 lead 双向通信。
   * 外部后端不可用（未装 tmux、非 iTerm 环境等）时回退到进程内，保证不崩溃。
   */
  spawnTeammate(
    name: string,
    task: string,
    runAgent: RunAgent,
    checker?: PermissionChecker
  ): void {
    if (this.mode === "in-process") {
      this.spawnInProcess(name, task, runAgent, checker);
      return;
    }
    try {
      this.spawnExternal(name, task);
    } catch {
      // 外部后端拉起失败（缺依赖 / 平台不支持）时退回进程内模式
      this.spawnInProcess(name, task, runAgent, checker);
    }
  }

  /**
   * tmux / iTerm 后端：把队友作为独立进程在新窗格 / 标签页里拉起。
   * 队友进程通过 `--team-dir` 指向的同一份邮箱目录连回团队，
   * lead 派任务、worker 发 idle+结果都落在这份目录里，双向对得上。
   */
  private spawnExternal(name: string, task: string): void {
    const member = this.addMember(name);
    member.active = true;

    // 登记名称，供 SendMessage 按名字投递
    getNameRegistry().register(name, name);

    // 外部队友的进度事件不在本进程内，UI 只反映其存活状态
    member.uiState = {
      name,
      teamName: this.name,
      status: "running",
      progress: createProgress(),
      startTime: Date.now(),
      spinnerVerb: randomVerb(),
    };

    // 队友入口与 main.tsx 一致：bun 执行本仓库入口脚本并带上 --teammate 相关 flag。
    // flag 名对齐 teammate.ts 的 parseTeammateFlags。团队名要单独传：共享任务板
    // 按团队名解析到同一份 tasks.json，队友进程靠它接上同一张表。
    const entry = process.argv[1] ?? "src/main.tsx";
    const config: SpawnConfig = {
      mode: this.mode,
      command: "bun",
      args: [
        "run",
        entry,
        "--teammate",
        "--team-dir",
        this.mailboxDir,
        "--team-name",
        this.name,
        "--member-name",
        name,
        "--task",
        task,
      ],
      cwd: this.workDir,
    };

    // 拉起外部进程，记录 cancel/paneId 到 member 上供 stop 使用
    const { cancel, paneId } = spawnTeammateProcess(config);
    member.cancel = cancel;
    member.paneId = paneId;
    member.external = true;
  }

  /**
   * 启动 in-process 队友：在后台运行 agent 主循环，完成后发送 idle 通知，
   * 然后轮询信箱等待新任务。收到 shutdown 消息或被 cancel 时退出循环。
   * 走的是 idle-poll-continue 模式：干完一轮就报闲，然后接着等下一件事。
   */
  private spawnInProcess(
    name: string,
    task: string,
    runAgent: RunAgent,
    checker?: PermissionChecker
  ): void {
    const member = this.addMember(name);
    member.active = true;
    member.checker = checker;

    // 把成员名字登记到全局名称注册表，供 SendMessage 按名字解析投递
    getNameRegistry().register(name, name);

    // 为进度追踪创建 UI 状态
    const uiState: TeammateUIState = {
      name,
      teamName: this.name,
      status: "running",
      progress: createProgress(),
      startTime: Date.now(),
      spinnerVerb: randomVerb(),
    };
    member.uiState = uiState;

    // agent 事件回调：更新进度
    const onEvent: AgentEventCallback = (event) => {
      switch (event.type) {
        case "tool_use":
          if (event.toolName && event.args) {
            recordToolUse(uiState.progress, event.toolName, event.args);
          }
          break;
        case "usage":
          if (event.usage) {
            recordTokens(
              uiState.progress,
              event.usage.inputTokens,
              event.usage.outputTokens,
            );
          }
          break;
        case "stream_text":
          if (event.text) {
            uiState.lastMessage = event.text;
          }
          break;
      }
    };

    // 主循环：执行任务 → idle 通知 → 轮询信箱 → 收到新消息继续执行
    void (async () => {
      let nextPrompt = task;
      let idleReason = "available";
      try {
        while (member.active) {
          // 执行一轮 agent
          uiState.status = "running";
          const result = await runAgent(nextPrompt, onEvent);
          uiState.lastMessage = result.length > 200 ? result.slice(0, 200) + "..." : result;

          // 计划模式的队友：一轮跑完意味着它调了 ExitPlanMode，计划已经落到磁盘。
          // 把计划交给 Lead 审批，通过了才解除只读限制开始动手。
          if (member.checker?.mode === "plan") {
            uiState.status = "idle";
            const next = await this.runPlanApproval(member, this.readPlanForReview());
            if (next === null) break;
            nextPrompt = next;
            continue;
          }

          // 向 lead 发送 idle 通知
          uiState.status = "idle";
          await this.leadMailbox.send(
            name,
            `[idle] ${name} (reason: ${idleReason})`
          );
          idleReason = "available";

          // 轮询信箱等待新消息或 shutdown
          const pollResult = await this.waitForNextPromptOrShutdown(member);
          if (pollResult.shutdown || !member.active) {
            // 收工前先给 Lead 一个明确答复，让它知道可以回收窗格了。
            // 队友这里一律同意：它已经处在空闲轮询里，手上没有干到一半的活。
            const req = pollResult.shutdown;
            if (req && req.type === MSG_SHUTDOWN_REQUEST) {
              const resp = shutdownResponse(
                member.name, req.requestId ?? "", true, "acknowledged, shutting down");
              await this.leadMailbox.send(member.name, resp.text, resp);
            }
            break;
          }
          nextPrompt = pollResult.prompt;
        }

        uiState.status = "completed";
      } catch (e) {
        uiState.status = "failed";
        uiState.lastMessage = (e as Error).message;
        await this.leadMailbox.send(name, `[idle] ${name} (reason: failed)`);
      } finally {
        member.active = false;
        if (uiState.status === "running") {
          uiState.status = "idle";
        }
        // 队友退出时持久化对话记录，用于调试
        if (member.conversation) {
          try {
            saveTranscript(this.workDir, this.name, name, member.conversation);
          } catch {
            // best-effort：持久化失败不影响正常退出
          }
        }
      }
    })();
  }

  /**
   * 阻塞等待直到队友信箱有新消息。返回拼接后的 prompt 或 shutdown 标志。
   */
  private async waitForNextPromptOrShutdown(
    member: Member
  ): Promise<{ prompt: string; shutdown?: FileMailMessage }> {
    while (member.active) {
      await new Promise((r) => setTimeout(r, Team.IDLE_POLL_INTERVAL_MS));
      const msgs = member.mailbox.receiveSync();
      if (msgs.length === 0) continue;

      // 关闭请求返回消息本身而不是布尔值，调用方要拿它的 requestId 做应答
      const shutdown = msgs.find((m) => isShutdownRequest(m));
      if (shutdown) return { prompt: "", shutdown };

      // 拼接所有消息作为下一轮的 user prompt
      const prompt = msgs
        .map((m) => `From ${m.from}: ${m.text}`)
        .join("\n\n");
      return { prompt: `You have new messages from your team:\n\n${prompt}` };
    }
    return { prompt: "", shutdown: shutdownRequest("lead", "member deactivated") };
  }

  /**
   * 把队友写好的计划发给 Lead，阻塞等待批复，返回下一轮该喂给模型的 prompt。
   *
   * 队友这时候手上是只读权限，等多久都不会造成破坏，所以这里不设超时：
   * 与其超时后自作主张开始改文件，不如一直等着，由用户从 Lead 那边推进。
   * 返回 null 表示队友已停用，调用方应退出主循环。
   */
  private readPlanForReview(): string {
    try {
      const text = readFileSync(getOrCreatePlanPath(this.workDir), "utf-8");
      if (text.trim()) return text;
    } catch {
      // 落到下面的兜底文案
    }
    return "（计划文件为空，队友可能未按要求写入计划）";
  }

  private async runPlanApproval(member: Member, plan: string): Promise<string | null> {
    const req = planApprovalRequest(member.name, plan);
    await this.leadMailbox.send(member.name, req.text, req);

    while (member.active) {
      await new Promise((r) => setTimeout(r, Team.IDLE_POLL_INTERVAL_MS));
      for (const m of member.mailbox.receiveSync()) {
        // 只认对应这次请求的批复，别的消息留到下一轮再处理
        if (m.type === MSG_PLAN_APPROVAL_RESPONSE && m.requestId === req.requestId) {
          // 批准后切回正常权限，队友可以改文件了；驳回则留在计划模式重写计划
          if (approved(m) && member.checker) member.checker.mode = "default";
          return approved(m)
            ? "Lead 已批准你的计划，现在按计划开始执行。"
            : `Lead 驳回了你的计划，修改意见：${m.text}\n请据此修订计划后再次提交。`;
        }
      }
    }
    return null;
  }

  getMember(name: string): Member | undefined {
    return this.members.get(name);
  }

  async sendMessage(from: string, to: string, content: string): Promise<void> {
    const member = this.members.get(to);
    if (!member) {
      throw new Error(`Member '${to}' not found in team '${this.name}'`);
    }
    await member.mailbox.send(from, content);
  }

  async stopMember(name: string): Promise<void> {
    const member = this.members.get(name);
    if (member) {
      await this.stopOne(member);
      this.persist();
    }
  }

  async stopAll(): Promise<void> {
    for (const member of this.members.values()) {
      await this.stopOne(member);
    }
  }

  /**
   * 停止单个队友：标记为非激活并更新 UI 状态。
   * 外部队友（tmux/iTerm）先往其信箱写 shutdown 通知让 worker 优雅退出，
   * 再调用 cancel 兜底强杀窗格；进程内队友仅需 cancel。
   */
  private async stopOne(member: Member): Promise<void> {
    member.active = false;
    if (member.uiState && member.uiState.status === "running") {
      member.uiState.status = "stopped";
    }
    if (member.external) {
      try {
        await member.mailbox.send("lead", `${Team.SHUTDOWN_PREFIX} stop`);
      } catch {
        // best-effort：写 shutdown 失败仍继续走 cancel 兜底
      }
    }
    member.cancel?.();
  }

  listMembers(): Member[] {
    return [...this.members.values()];
  }

  getTeammateStates(): TeammateUIState[] {
    return this.listMembers()
      .filter((m) => m.uiState)
      .map((m) => m.uiState!);
  }
}

export class TeamManager {
  private teams = new Map<string, Team>();
  private workDir: string;
  // 每个团队一份共享任务库，落盘在 <团队目录>/tasks.json
  private taskStores = new Map<string, SharedTaskStore>();

  constructor(workDir: string) {
    this.workDir = workDir;
  }

  private teamDir(name: string): string {
    return teamDir(name);
  }

  create(
    name: string,
    mode: TeamMode = detectBackend(),
    opts: { leadAgentId?: string; description?: string } = {}
  ): Team {
    const team = new Team(name, mode, this.workDir);
    team.leadAgentId = opts.leadAgentId ?? "";
    team.description = opts.description;
    this.teams.set(name, team);
    // 新建团队时初始化一份空的共享任务库
    const store = new SharedTaskStore(join(this.teamDir(name), "tasks.json"));
    store.initEmpty();
    this.taskStores.set(name, store);
    team.persist();
    return team;
  }

  /**
   * 先查内存，未命中再看磁盘上有没有 config.json。
   *
   * 从磁盘重建出来的 Team 只带元信息，成员没有运行中的 agent，
   * 够 SendMessage 按名字投递和 UI 展示用；要真正让某个成员跑起来还得重新 spawn。
   */
  get(name: string): Team | undefined {
    const cached = this.teams.get(name);
    if (cached) return cached;

    const tf = readTeamFile(name);
    if (!tf) return undefined;

    const mode = (tf.members.find((m) => m.backendType)?.backendType ??
      "in-process") as TeamMode;
    const team = new Team(tf.name, mode, this.workDir);
    team.leadAgentId = tf.leadAgentId;
    team.description = tf.description;
    team.createdAt = tf.createdAt;
    for (const m of tf.members) {
      const member = team.addMember(m.name);
      member.agentId = m.agentId;
      member.agentType = m.agentType;
      member.model = m.model;
      member.worktreePath = m.worktreePath;
      member.joinedAt = m.joinedAt;
      member.active = m.isActive === true;
    }
    this.teams.set(name, team);
    return team;
  }

  /** 获取团队的共享任务库；内存无缓存时（例如队友进程）从磁盘 tasks.json 加载。 */
  getTaskStore(teamName: string): SharedTaskStore {
    const cached = this.taskStores.get(teamName);
    if (cached) return cached;
    const store = new SharedTaskStore(join(this.teamDir(teamName), "tasks.json"));
    this.taskStores.set(teamName, store);
    return store;
  }

  list(): Team[] {
    return [...this.teams.values()];
  }

  async delete(name: string): Promise<void> {
    const team = this.teams.get(name);
    if (team) {
      // 解绑该团队成员在全局名称注册表里的映射
      const registry = getNameRegistry();
      for (const member of team.listMembers()) {
        registry.unregister(member.name);
      }
      await team.stopAll();
      this.teams.delete(name);
    }
    this.taskStores.delete(name);
    // 团队目录里是 config.json、tasks.json 和收件箱，团队没了就一起清掉，
    // 免得下次同名团队捞到上一次的残留
    rmSync(teamDir(name), { recursive: true, force: true });
  }

  getAllTeammateStates(): TeammateUIState[] {
    return this.list().flatMap((t) => t.getTeammateStates());
  }

  /**
   * 读取所有团队 lead 信箱中的未读消息，以 XML 标签格式返回。
   * 用 <team-notification> 标签包裹，让模型能结构化解析团队通知。
   */
  drainLeads(): string[] {
    const out: string[] = [];
    for (const team of this.teams.values()) {
      const msgs = team.leadMailbox.receiveSync();
      if (msgs.length === 0) continue;
      const lines: string[] = [];
      lines.push(`<team-notification team="${team.name}">`);
      for (const msg of msgs) {
        lines.push(`from=${msg.from}: ${msg.text}`);
      }
      lines.push("</team-notification>");
      out.push(lines.join("\n"));
    }
    return out;
  }
}
