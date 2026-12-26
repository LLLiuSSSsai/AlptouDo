
import { basename, dirname } from "node:path";
import { loadConfig } from "./config/config.js";
import { createClient } from "./llm/client.js";
import { ConversationManager } from "./conversation/conversation.js";
import { buildSystemPrompt, detectEnvironment } from "./prompt/builder.js";
import { ToolRegistry } from "./tools/registry.js";
import { ReadFileTool } from "./tools/read-file.js";
import { BashTool } from "./tools/bash.js";
import { GlobTool } from "./tools/glob.js";
import { GrepTool } from "./tools/grep.js";
import { WriteFileTool } from "./tools/write-file.js";
import { EditFileTool } from "./tools/edit-file.js";
import { ToolSearchTool } from "./tools/tool-search.js";
import { SyntheticOutputTool } from "./tools/synthetic-output.js";
import { EnterWorktreeTool } from "./tools/enter-worktree.js";
import { ExitWorktreeTool } from "./tools/exit-worktree.js";
import { PermissionChecker } from "./permissions/checker.js";
import { Agent } from "./agent/agent.js";
import { FileStateCache } from "./tools/file-state-cache.js";
import { FileMailbox, FileMailMessage } from "./teams/file-mailbox.js";
import { TeamManager } from "./teams/team.js";
import { SendMessageTool } from "./teams/tools.js";
import {
  TaskCreateTool,
  TaskGetTool,
  TaskListTool,
  TaskUpdateTool,
} from "./teams/task-tools.js";
import { SkillCatalog, buildSkillSection } from "./skills/catalog.js";
import { LoadSkillTool } from "./skills/load-skill-tool.js";
import { InstallSkillTool } from "./skills/install-tool.js";
import type { SkillHost } from "./skills/skill.js";
import { MCPManager } from "./mcp/manager.js";
import { MCPToolWrapper } from "./mcp/tool-wrapper.js";
import type { MCPServerConfig } from "./config/config.js";

interface TeammateArgs {
  teamDir: string;
  teamName: string;
  memberName: string;
  initialTask: string;
  providerName?: string;
}

export function parseTeammateFlags(args: string[]): TeammateArgs | null {
  if (!args.includes("--teammate")) return null;

  let teamDir = "";
  let teamName = "";
  let memberName = "";
  let initialTask = "";
  let providerName: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--team-dir" && args[i + 1]) teamDir = args[++i];
    if (args[i] === "--team-name" && args[i + 1]) teamName = args[++i];
    if (args[i] === "--member-name" && args[i + 1]) memberName = args[++i];
    if (args[i] === "--task" && args[i + 1]) initialTask = args[++i];
    if (args[i] === "--provider" && args[i + 1]) providerName = args[++i];
  }

  if (!teamDir || !memberName || !initialTask) return null;
  // 团队名用于解析共享任务板；没带这个 flag 时从邮箱目录路径兜底推出来。
  // 邮箱目录是 <团队目录>/inboxes，所以团队名要往上取一层
  if (!teamName) {
    const leaf = basename(teamDir);
    teamName = leaf === "inboxes" ? basename(dirname(teamDir)) : leaf;
  }
  return { teamDir, teamName, memberName, initialTask, providerName };
}

// ShutdownPrefix marks a mailbox message as a request to terminate the teammate.
const ShutdownPrefix = "[shutdown]";

// LeadName is the conventional mailbox recipient for the coordinator.
const LeadName = "lead";

function isShutdownRequest(msg: FileMailMessage): boolean {
  return msg.text.trimStart().startsWith(ShutdownPrefix);
}

function createIdleNotification(memberName: string): FileMailMessage {
  return {
    from: memberName,
    text: `[idle] ${memberName} has completed their task and is waiting for new instructions.`,
    timestamp: new Date().toISOString(),
  };
}

/**
 * 组装队友工具集：文件与命令工具、工具检索、Worktree 切换、Skill、MCP 扩展，
 * 再加上团队协作工具（按自己的名字发消息，以及读写团队共享任务板）。任务板按
 * 团队名解析到同一份 tasks.json，所以队友之间看到的是同一张表。
 *
 * Agent 不在其中，调用树到队友这一层为止，队友不再往下派子 Agent。
 * TeamCreate 与 TeamDelete 也不在其中，组建和解散团队是 Lead 的职责。
 */
export async function buildTeammateRegistry(opts: {
  workDir: string;
  teamName: string;
  memberName: string;
  catalog: SkillCatalog;
  skillHost: SkillHost;
  mcpServers?: MCPServerConfig[];
}): Promise<ToolRegistry> {
  const registry = new ToolRegistry();
  registry.register(new ReadFileTool());
  registry.register(new BashTool());
  registry.register(new GlobTool());
  registry.register(new GrepTool());
  registry.register(new WriteFileTool());
  registry.register(new EditFileTool());

  registry.register(new ToolSearchTool(registry));
  registry.register(new SyntheticOutputTool());
  registry.register(new EnterWorktreeTool());
  registry.register(new ExitWorktreeTool());

  // 不传 forkHost，声明 fork 模式的 skill 会退回 inline 执行
  registry.register(new LoadSkillTool(opts.catalog, opts.skillHost));
  registry.register(new InstallSkillTool(opts.workDir, opts.catalog));

  const teamManager = new TeamManager(opts.workDir);
  registry.register(new SendMessageTool(teamManager, opts.memberName));
  registry.register(new TaskCreateTool(teamManager, opts.teamName, opts.memberName));
  registry.register(new TaskGetTool(teamManager, opts.teamName));
  registry.register(new TaskListTool(teamManager, opts.teamName));
  registry.register(new TaskUpdateTool(teamManager, opts.teamName));

  const mcpServers = opts.mcpServers ?? [];
  if (mcpServers.length > 0) {
    try {
      const mgr = new MCPManager();
      const result = await mgr.connectAll(mcpServers);
      for (const { serverName, tool } of result.tools) {
        const client = mgr.getClient(serverName);
        if (client) registry.register(new MCPToolWrapper(client, serverName, tool));
      }
      for (const { serverName, error } of result.errors) {
        console.error(`MCP error [${serverName}]: ${error}`);
      }
    } catch (e) {
      // MCP 连不上不应该拖垮队友进程
      console.error(`MCP setup failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  return registry;
}

export async function runTeammate(args: TeammateArgs): Promise<void> {
  const cfg = loadConfig();
  const provider = args.providerName
    ? cfg.providers.find((p) => p.name === args.providerName) ?? cfg.providers[0]
    : cfg.providers[0];

  const workDir = process.cwd();
  const conv = new ConversationManager();

  // Skill 目录既要进系统提示词让模型知道有哪些技能可用，也要挂到 LoadSkill
  // 工具上供模型按名字加载
  const catalog = new SkillCatalog();
  catalog.load(workDir);
  const skillHost: SkillHost = {
    activateSkill: (name, body) =>
      conv.addSystemReminder(`<skill-name>${name}</skill-name>\n${body}`),
  };

  const env = detectEnvironment(workDir);
  env.model = provider.model;
  const systemPrompt = buildSystemPrompt(env, {
    skillSection: buildSkillSection(catalog, workDir),
  });
  const client = await createClient(provider, systemPrompt);

  const registry = await buildTeammateRegistry({
    workDir,
    teamName: args.teamName,
    memberName: args.memberName,
    catalog,
    skillHost,
    mcpServers: cfg.mcp_servers,
  });

  const checker = new PermissionChecker(workDir, "acceptEdits");

  const agent = new Agent({
    client,
    registry,
    checker,
    conversation: conv,
    workDir: process.cwd(),
    fileStateCache: new FileStateCache(),
  });

  // Start with initial task
  conv.addUserMessage(args.initialTask);

  let output = "";
  for await (const event of agent.run()) {
    switch (event.type) {
      case "stream_text":
        output += event.text;
        process.stdout.write(event.text);
        break;
      case "tool_result":
        console.log(`[${event.toolName}] ${event.isError ? "ERROR" : "OK"} (${event.elapsed.toFixed(1)}s)`);
        break;
      case "loop_complete":
        console.log("\n--- Task complete ---");
        break;
      case "error":
        console.error(`Error: ${event.error.message}`);
        break;
    }
  }

  // Notify the lead that this teammate finished its initial task.
  const mailbox = new FileMailbox(args.teamDir, args.memberName);
  const leadMailbox = new FileMailbox(args.teamDir, LeadName);
  await leadMailbox.send(args.memberName, createIdleNotification(args.memberName).text);

  // Poll mailbox for follow-up messages
  for await (const msg of mailbox.poll(2000)) {
    // Graceful shutdown: stop polling and exit when the lead requests it.
    if (isShutdownRequest(msg)) {
      console.log(`\n[Shutdown requested] ${args.memberName} exiting.`);
      break;
    }

    console.log(`\n[Message from ${msg.from}]: ${msg.text}`);
    conv.addUserMessage(msg.text);
    for await (const event of agent.run()) {
      if (event.type === "stream_text") {
        process.stdout.write(event.text);
      }
    }

    // Notify the lead after completing each follow-up task.
    await leadMailbox.send(args.memberName, createIdleNotification(args.memberName).text);
  }
}
