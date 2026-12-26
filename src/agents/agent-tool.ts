
import type { Tool, ToolResult, ToolContext } from "../tools/types.js";
import { strArg, boolArg } from "../tools/types.js";
import type { AgentDefinition } from "./definition.js";
import { BUILTIN_AGENTS } from "./definition.js";
import { loadAgentDefinitions } from "./loader.js";
import { ToolRegistry } from "../tools/registry.js";
import type { ConversationManager, ToolUseBlock, ToolResultBlock } from "../conversation/conversation.js";
import type { TeamManager, RunAgent } from "../teams/team.js";
import { TaskCreateTool, TaskGetTool, TaskListTool, TaskUpdateTool } from "../teams/task-tools.js";
import { SendMessageTool } from "../teams/tools.js";
import { ALL_AGENT_DISALLOWED_TOOLS, TEAMMATE_DISALLOWED_TOOLS } from "./tool-filter.js";
import { PermissionChecker } from "../permissions/checker.js";
import { buildWorktreeNotice, createAgentWorktree } from "../worktree/worktree.js";
import { randomBytes } from "node:crypto";

/** fork 关闭时，省略 subagent_type 的回退目标 */
const GENERAL_PURPOSE_AGENT_TYPE = "general-purpose";

/** worktree 目录名。用随机串而不是任务描述，描述里的空格和中文没法直接当分支名。 */
function newAgentSlug(): string {
  return `agent-a${randomBytes(4).toString("hex").slice(0, 7)}`;
}

// Fork 子 Agent 的前导标记——用于嵌套 fork 检测
const FORK_BOILERPLATE_TAG = "<fork_boilerplate>";
const FORK_QUERY_SOURCE = "agent:builtin:fork";

// Fork 子 Agent 注入的系统指令
const FORK_BOILERPLATE = `${FORK_BOILERPLATE_TAG}
You are a forked worker process. You are NOT the main agent.
Rules (non-negotiable):
1. Do NOT fork again.
2. Do NOT converse, ask questions, or request confirmation.
3. Use tools directly: read files, search code, make changes.
4. Stay strictly within your assigned task scope.
5. Final report must be under 500 characters, starting with "Scope:".
</fork_boilerplate>`;

export class AgentTool implements Tool {
  name = "Agent";
  description = "Launch a sub-agent to handle complex, multi-step tasks.";
  category = "read" as const;

  private definitions: AgentDefinition[];
  private registry: ToolRegistry;
  private conversation?: ConversationManager;

  // 标识当前 AgentTool 实例所处的派生上下文；
  // 非空且等于 FORK_QUERY_SOURCE 时禁止再次 fork
  querySource = "";

  /** 可选：团队管理器，启用 team_name 参数。 */
  private teamManager?: TeamManager;
  private workDir: string;
  /**
   * 关掉 fork 后，省略 subagent_type 不再 fork，而是回退到通用 agent。
   * 用「关闭」而不是「开启」语义，是为了让默认值就是默认行为（fork 可用），
   * 每个构造点不必都显式赋值。
   */
  forkDisabled = false;
  /**
   * 可选：生成队友 RunAgent 的工厂。接收队友专属的工具注册表
   * （已注入团队共享任务板工具），返回运行该队友 agent 主循环的回调。
   */
  private teamRunAgentFactory?: (
    registry: ToolRegistry,
    checker?: PermissionChecker
  ) => RunAgent;

  private spawnHandler: (
    definition: AgentDefinition,
    prompt: string,
    background: boolean,
    modelOverride?: string,
    workDirOverride?: string,
  ) => Promise<string>;

  private forkHandler?: (
    prompt: string,
    conversation: ConversationManager,
    registry: ToolRegistry,
    modelOverride?: string,
  ) => Promise<string>;

  constructor(
    workDir: string,
    registry: ToolRegistry,
    spawnHandler: (
      def: AgentDefinition,
      prompt: string,
      bg: boolean,
      modelOverride?: string,
      workDirOverride?: string,
    ) => Promise<string>,
    conversation?: ConversationManager,
    forkHandler?: (prompt: string, conversation: ConversationManager, registry: ToolRegistry, modelOverride?: string) => Promise<string>,
  ) {
    this.definitions = loadAgentDefinitions(workDir);
    this.workDir = workDir;
    this.registry = registry;
    this.spawnHandler = spawnHandler;
    this.conversation = conversation;
    this.forkHandler = forkHandler;
  }

  /**
   * 设置团队管理器和队友运行回调，启用 team_name 参数。
   * 设置后 Agent 工具可以直接生成队友，无需单独的 SpawnTeammate 工具。
   */
  setTeamManager(
    mgr: TeamManager,
    runAgentFactory: (registry: ToolRegistry, checker?: PermissionChecker) => RunAgent
  ): void {
    this.teamManager = mgr;
    this.teamRunAgentFactory = runAgentFactory;
  }

  schema(): Record<string, unknown> {
    const agentTypes = this.definitions.map((d) => d.name);
    return {
      name: this.name,
      description: this.buildDescription(),
      input_schema: {
        type: "object",
        properties: {
          description: { type: "string", description: "Short description of what the agent will do" },
          prompt: { type: "string", description: "The task for the agent to perform" },
          subagent_type: {
            type: "string",
            enum: agentTypes,
            description: "Agent type. Omit to fork current conversation context.",
          },
          model: {
            type: "string",
            enum: ["sonnet", "opus", "haiku"],
            description: "Override the model for this agent.",
          },
          run_in_background: { type: "boolean", description: "Run in background", default: false },
          isolation: {
            type: "string",
            enum: ["worktree"],
            description:
              "Set to 'worktree' to run the agent in its own Git worktree, so its edits " +
              "cannot collide with the parent or with other agents working in parallel.",
          },
          plan_mode_required: {
            type: "boolean",
            description:
              "Only meaningful together with team_name. When true, the teammate starts in " +
              "plan mode: it can read and investigate but cannot modify anything until it " +
              "submits a plan and you approve it via SendMessage with " +
              "type='plan_approval_response'. Use it for risky or ambiguous tasks where a " +
              "wrong direction would cost a lot of rework.",
          },
          team_name: {
            type: "string",
            description:
              "REQUIRED when creating team members. Spawns the agent as a long-running " +
              "teammate under this team (created via TeamCreate). Unlike regular sub-agents, " +
              "team members persist after the lead returns and communicate via SendMessage. " +
              "Without team_name the agent runs as a one-shot sub-agent that blocks and returns inline.",
          },
        },
        required: ["description", "prompt"],
      },
    };
  }

  private buildDescription(): string {
    let desc = `Launch a sub-agent to handle a complex task. Each sub-agent runs independently with its own context. The sub-agent cannot see the current conversation.

This is ONE tool with multiple roles. Roles are NOT separate tools — you pick one by passing its name in the "subagent_type" parameter. Do not search for a tool named after a role; call THIS tool ("Agent") and set "subagent_type".

Available roles for the "subagent_type" parameter:`;

    for (const def of this.definitions) {
      desc += `\n- ${def.name}: ${def.description}`;
    }

    desc += `

Example call shape:
{
  "name": "Agent",
  "input": {
    "subagent_type": "<role from the list above>",
    "description": "Short task label",
    "prompt": "Detailed instructions — the sub-agent has zero prior context"
  }
}

Write a detailed prompt explaining what the sub-agent should do and why — it has no prior context.
When tasks are independent, launch multiple sub-agents in parallel by making multiple Agent tool calls in a single response.`;
    return desc;
  }

  async execute(args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
    const description = strArg(args, "description");
    const prompt = strArg(args, "prompt");
    if (!description || !prompt) {
      return { output: "Error: description and prompt are required", isError: true };
    }

    // 省略 subagent_type 时的走向由配置决定：fork 开着就继承父对话，关着就当成
    // 没指定类型，回退到通用 agent。这里不报错，模型只是没填一个可选参数，
    // 为此中断一次调用不值得，回退到通用 agent 一样能把活干了。
    const subagentType =
      strArg(args, "subagent_type") || (this.forkDisabled ? GENERAL_PURPOSE_AGENT_TYPE : "");
    const modelOverride = strArg(args, "model");
    const background = boolArg(args, "run_in_background");
    const teamName = strArg(args, "team_name");
    const isolation = strArg(args, "isolation");

    // Team-member 路径：team_name 优先于 fork/subagent，将 agent 作为
    // 长驻队友运行，完成后通过 SendMessage / mailbox 通知 lead。
    if (teamName && this.teamManager && this.teamRunAgentFactory) {
      return this.runAsTeammate(
        teamName, description, prompt,
        args["plan_mode_required"] === true, isolation === "worktree");
    }

    // Fork 路径：没有指定 subagent_type 时继承父对话上下文
    if (!subagentType) {
      return this.runFork(prompt, description, modelOverride);
    }

    // 定义路径：按 subagent_type 查找 Agent 定义
    const definition = this.definitions.find((d) => d.name === subagentType);
    if (!definition) {
      return {
        output: `Error: unknown agent type '${subagentType}'. Available: ${this.definitions.map((d) => d.name).join(", ")}`,
        isError: true,
      };
    }

    // worktree 隔离：给子 Agent 单开一份工作副本，它的改动落在自己的分支上，
    // 和父 Agent 以及并行跑的其他子 Agent 都不会撞。
    let effectivePrompt = prompt;
    let workDirOverride: string | undefined;
    if (isolation === "worktree" || definition.isolation === "worktree") {
      try {
        const wt = createAgentWorktree(newAgentSlug());
        workDirOverride = wt.path;
        effectivePrompt = `${buildWorktreeNotice(this.workDir, wt.path)}

${prompt}`;
      } catch (e) {
        return { output: `Error creating agent worktree: ${(e as Error).message}`, isError: true };
      }
    }

    try {
      const output = await this.spawnHandler(
        definition, effectivePrompt, background || !!definition.background,
        modelOverride, workDirOverride);
      return { output, isError: false };
    } catch (err) {
      return {
        output: `Agent error: ${(err as Error).message}`,
        isError: true,
      };
    }
  }

  /**
   * Team-member 模式：在指定团队中生成一个长驻队友。
   * 委托给 Team.spawnTeammate() 启动 idle-poll 主循环。
   */
  private runAsTeammate(
    teamName: string,
    description: string,
    prompt: string,
    planModeRequired: boolean,
    worktreeIsolation: boolean,
  ): ToolResult {
    // 团队不存在就顺手建一个：coordinator 模式下 TeamCreate 不在白名单里，
    // 要求 Lead 先建团队再派人，它会卡在第一步。
    const team =
      this.teamManager!.get(teamName) ??
      this.teamManager!.create(teamName, undefined, {
        leadAgentId: "lead",
        description,
      });

    // 从 description 派生队友名称，去重
    let memberName = description
      .replace(/\s+/g, "-")
      .toLowerCase()
      .slice(0, 30);
    let suffix = 2;
    const base = memberName;
    while (team.getMember(memberName)) {
      memberName = `${base}-${suffix++}`;
    }

    // 构建队友专属工具注册表：复制父注册表，再注入团队级任务工具与本名 SendMessage
    // （按名覆盖继承来的个人版同名工具，让队友之间共享同一份任务列表）。
    // 复制时挡掉两类：一类是任何子 Agent 都不该有的，另一类是团队成员管理工具。
    const teammateRegistry = new ToolRegistry();
    for (const tool of this.registry.listTools()) {
      if (ALL_AGENT_DISALLOWED_TOOLS.has(tool.name)) continue;
      if (TEAMMATE_DISALLOWED_TOOLS.has(tool.name)) continue;
      teammateRegistry.register(tool);
    }
    teammateRegistry.register(new SendMessageTool(this.teamManager!, memberName));
    teammateRegistry.register(new TaskCreateTool(this.teamManager!, teamName, memberName));
    teammateRegistry.register(new TaskGetTool(this.teamManager!, teamName));
    teammateRegistry.register(new TaskListTool(this.teamManager!, teamName));
    teammateRegistry.register(new TaskUpdateTool(this.teamManager!, teamName));

    // 计划模式的队友要由这里建检查器：团队层批复通过后要就地把它调回 default，
    // 检查器留在 spawnSubAgent 内部的话没人拿得到句柄。
    const checker = planModeRequired
      ? new PermissionChecker(this.workDir, "plan")
      : undefined;

    // worktree 隔离：队友在自己的分支上改，收敛阶段再合回来
    let teammatePrompt = prompt;
    if (worktreeIsolation) {
      try {
        const wt = createAgentWorktree(newAgentSlug());
        team.setMemberMeta(memberName, { worktreePath: wt.path });
        teammatePrompt = `${buildWorktreeNotice(this.workDir, wt.path)}

${prompt}`;
      } catch (e) {
        return {
          output: `Error creating teammate worktree: ${(e as Error).message}`,
          isError: true,
        };
      }
    }

    const runAgent = this.teamRunAgentFactory!(teammateRegistry, checker);
    team.spawnTeammate(memberName, teammatePrompt, runAgent, checker);
    return {
      output: `Teammate '${memberName}' spawned in team '${teamName}' (mode: ${team.mode})` +
        `${planModeRequired ? ", starting in plan mode" : ""}. ` +
        `The teammate is now working on the assigned task.`,
      isError: false,
    };
  }

  /**
   * Fork 模式：继承父对话上下文，在后台运行。
   * 与定义模式不同，fork 子 Agent 能看到父对话的全部历史，
   * 实现 prompt-cache prefix 的字节对齐以提高缓存命中率。
   */
  private async runFork(
    prompt: string,
    description: string,
    modelOverride: string,
  ): Promise<ToolResult> {
    if (!this.conversation || !this.forkHandler) {
      return { output: "Error: fork requires parent conversation context", isError: true };
    }

    // 嵌套 fork 检测——两层防护：
    // (1) 主检测：querySource 标记（即使对话被压缩也能检测）
    // (2) 回退：扫描对话历史中的 fork 标记
    if (this.querySource === FORK_QUERY_SOURCE) {
      return {
        output: "Error: cannot fork from a forked agent. Use subagent_type to spawn a definition-based agent instead.",
        isError: true,
      };
    }
    for (const msg of this.conversation.getMessages()) {
      if (msg.content.includes(FORK_BOILERPLATE_TAG)) {
        return {
          output: "Error: cannot fork from a forked agent. Use subagent_type to spawn a definition-based agent instead.",
          isError: true,
        };
      }
    }

    try {
      const { cloneRegistryForFork } = await import("./tool-filter.js");
      const forkedRegistry = cloneRegistryForFork(this.registry);
      const output = await this.forkHandler(
        `${FORK_BOILERPLATE}\n\nYour task:\n${prompt}`,
        this.conversation,
        forkedRegistry,
        modelOverride,
      );
      return {
        output: `Forked agent "${description}" launched in background. Results will arrive via task-notification.`,
        isError: false,
      };
    } catch (err) {
      return {
        output: `Fork error: ${(err as Error).message}`,
        isError: true,
      };
    }
  }
}
