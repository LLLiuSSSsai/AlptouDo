
import type { Tool, ToolResult } from "../tools/types.js";
import { strArg } from "../tools/types.js";
import type { TeamManager, RunAgent, Team } from "./team.js";
import { getNameRegistry } from "./registry.js";
import {
  MSG_PLAN_APPROVAL_RESPONSE,
  MSG_SHUTDOWN_REQUEST,
  MSG_SHUTDOWN_RESPONSE,
  MSG_TEXT,
  planApprovalResponse,
  shutdownRequest,
  shutdownResponse,
} from "./protocol.js";

function obj(props: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: "object", properties: props, required };
}

export class TeamCreateTool implements Tool {
  name = "TeamCreate";
  description = "Create a team for coordinating multiple agents.";
  category = "read" as const;
  constructor(private mgr: TeamManager) {}
  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: obj(
        {
          team_name: { type: "string", description: "Name for the team" },
          description: { type: "string", description: "What this team will work on" },
        },
        ["team_name"]
      ),
    };
  }
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const requested = strArg(args, "team_name");
    if (!requested) return { output: "Error: team_name is required", isError: true };

    // 重名自动加序号。让 Lead 自己去想一个没被占用的名字属于给它加无谓的负担，
    // 它并不知道磁盘上已经存在哪些团队。
    let name = requested;
    for (let i = 2; this.mgr.get(name); i++) name = `${requested}-${i}`;

    const description = strArg(args, "description");
    const team = this.mgr.create(name, undefined, { leadAgentId: "lead", description });
    return {
      output: `Team '${team.name}' created (mode: ${team.mode}). ` +
        `Use Agent tool with team_name='${team.name}' to add teammates.`,
      isError: false,
    };
  }
}

export class SpawnTeammateTool implements Tool {
  name = "SpawnTeammate";
  description =
    "Spawn a teammate in a team to work on a task in the background. Its result is delivered back to you on the team channel when it finishes.";
  category = "read" as const;
  constructor(
    private mgr: TeamManager,
    private runAgent: RunAgent
  ) {}
  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: obj(
        {
          team: { type: "string", description: "Team name (created if missing)" },
          name: { type: "string", description: "Teammate name" },
          task: { type: "string", description: "The task for the teammate" },
        },
        ["team", "name", "task"]
      ),
    };
  }
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const team = strArg(args, "team");
    const name = strArg(args, "name");
    const task = strArg(args, "task");
    if (!team || !name || !task) {
      return { output: "Error: team, name and task are required", isError: true };
    }
    const t = this.mgr.get(team) ?? this.mgr.create(team);
    t.spawnTeammate(name, task, this.runAgent);
    return {
      output: `Teammate '${name}' spawned in team '${team}'. Its result will arrive on the team channel; keep working and watch for it.`,
      isError: false,
    };
  }
}

export class SendMessageTool implements Tool {
  name = "SendMessage";
  description = "Send a message to a teammate's mailbox. Use to='*' to broadcast to all teammates.";
  category = "read" as const;
  constructor(
    private mgr: TeamManager,
    private senderName = "lead",
  ) {}

  // 从发送者推断所属团队：队员在花名册里能查到自己；Lead 不在花名册里，
  // 取当前团队（本期同一时刻只活跃一个）。
  private senderTeam(): Team | undefined {
    const teams = this.mgr.list();
    for (const t of teams) {
      if (t.getMember(this.senderName)) return t;
    }
    return teams[0];
  }

  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: obj(
        {
          to: { type: "string", description: "Teammate name, or '*' to broadcast" },
          content: {
            type: "string",
            description:
              "Message content. For shutdown_request this is the reason; for " +
              "plan_approval_response this is your feedback when rejecting.",
          },
          type: {
            type: "string",
            enum: [
              MSG_TEXT,
              MSG_SHUTDOWN_REQUEST,
              MSG_SHUTDOWN_RESPONSE,
              MSG_PLAN_APPROVAL_RESPONSE,
            ],
            description:
              "Message kind, defaults to 'text'. Use 'shutdown_request' to ask a teammate " +
              "to wrap up (it replies with shutdown_response). Use 'plan_approval_response' " +
              "to answer a teammate's plan, together with 'approve' and, when rejecting, " +
              "feedback in 'content'.",
          },
          request_id: {
            type: "string",
            description:
              "Required for plan_approval_response: copy the requestId from the teammate's " +
              "plan approval request so it knows which plan you are answering.",
          },
          approve: {
            type: "boolean",
            description:
              "Required for plan_approval_response: true to let the teammate start " +
              "executing, false to send it back to revise.",
          },
        },
        ["to", "content"]
      ),
    };
  }
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const to = strArg(args, "to");
    const message = strArg(args, "content");
    const t = this.senderTeam();
    if (!t) return { output: "No active team found for this sender.", isError: true };

    // 结构化消息走独立通道：它们要带 requestId 和表态，拼进正文的话
    // 收件方还得从自然语言里猜，那就退回到「靠理解措辞来协调」了。
    const msgType = typeof args["type"] === "string" ? (args["type"] as string) : MSG_TEXT;
    if (msgType !== MSG_TEXT) {
      const requestId = typeof args["request_id"] === "string" ? (args["request_id"] as string) : "";
      const approve = typeof args["approve"] === "boolean" ? (args["approve"] as boolean) : undefined;
      let structured;
      switch (msgType) {
        case MSG_SHUTDOWN_REQUEST:
          structured = shutdownRequest(this.senderName, message);
          break;
        case MSG_SHUTDOWN_RESPONSE:
          if (approve === undefined) {
            return { output: "shutdown_response requires 'approve'.", isError: true };
          }
          structured = shutdownResponse(this.senderName, requestId, approve, message);
          break;
        case MSG_PLAN_APPROVAL_RESPONSE:
          if (!requestId || approve === undefined) {
            return {
              output: "plan_approval_response requires both 'request_id' and 'approve'.",
              isError: true,
            };
          }
          structured = planApprovalResponse(this.senderName, requestId, approve, message);
          break;
        default:
          return { output: `Unsupported message type ${msgType}.`, isError: true };
      }
      const target = to === "lead" ? t.leadMailbox : t.getMember(to)?.mailbox;
      if (!target) return { output: `Teammate '${to}' not found.`, isError: true };
      await target.send(this.senderName, structured.text, structured);
      return { output: `${msgType} sent to '${to}'.`, isError: false };
    }

    // 广播：发给团队里除发送者外的所有成员
    if (to === "*") {
      let count = 0;
      for (const member of t.listMembers()) {
        if (member.name === this.senderName) continue;
        await t.sendMessage(this.senderName, member.name, message);
        count++;
      }
      return { output: `Message broadcast to ${count} teammate(s).`, isError: false };
    }

    // 通过全局名称注册表把收件人名字解析成投递用的标识；解析不到就按原名兜底
    const recipient = getNameRegistry().resolve(to) ?? to;
    try {
      await t.sendMessage(this.senderName, recipient, message);
    } catch (e) {
      return { output: `Error: ${(e as Error).message}`, isError: true };
    }
    return { output: `Message sent to '${to}'.`, isError: false };
  }
}

export class ListTeamsTool implements Tool {
  name = "ListTeams";
  description = "List teams and their members.";
  category = "read" as const;
  constructor(private mgr: TeamManager) {}
  schema(): Record<string, unknown> {
    return { name: this.name, description: this.description, input_schema: obj({}, []) };
  }
  async execute(): Promise<ToolResult> {
    const teams = this.mgr.list();
    if (teams.length === 0) return { output: "No teams.", isError: false };
    const lines = teams.map((t) => {
      const members =
        t.listMembers().map((m) => `${m.name}${m.active ? " (active)" : ""}`).join(", ") || "(no members)";
      return `${t.name} [${t.mode}]: ${members}`;
    });
    return { output: lines.join("\n"), isError: false };
  }
}

export class TeamDeleteTool implements Tool {
  name = "TeamDelete";
  description = "Delete a team and stop its members.";
  category = "read" as const;
  constructor(private mgr: TeamManager) {}
  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: obj({ name: { type: "string" } }, ["name"]),
    };
  }
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const name = strArg(args, "name");
    await this.mgr.delete(name);
    return { output: `Team '${name}' deleted.`, isError: false };
  }
}
