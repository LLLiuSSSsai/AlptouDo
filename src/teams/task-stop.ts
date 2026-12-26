
import type { TeamManager } from "./team.js";
import type { Tool, ToolCategory, ToolContext, ToolResult } from "../tools/types.js";
import { strArg } from "../tools/types.js";

/**
 * 中止一个在跑的队员。
 * Coordinator 派错方向时用它及时止损，不用等队员把错的活干完。
 *
 * 接的是 TeamManager 而不是后台任务表：coordinator 模式下 Lead 派出去的是队员，
 * 由 Team 持有它们的 cancel，后台任务表里没有它们。
 */
export class TaskStopTool implements Tool {
  name = "TaskStop";
  description =
    "Stop a running teammate. Pass the teammate name as it appears in the from= field of a team-notification. " +
    "Use this when you sent a teammate in the wrong direction — for example when the user " +
    "changes requirements after you launched it.";
  category: ToolCategory = "command";

  constructor(private teamManager: TeamManager) {}

  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: {
        type: "object",
        properties: {
          teammate: {
            type: "string",
            description:
              "Name of the teammate to stop, exactly as it appears in the from= field of a team-notification",
          },
        },
        required: ["teammate"],
      },
    };
  }

  async execute(
    args: Record<string, unknown>,
    _ctx: ToolContext
  ): Promise<ToolResult> {
    const name = strArg(args, "teammate", "");
    if (!name) {
      return { output: "Error: teammate is required", isError: true };
    }

    // 队员名在团队之间可能重名，只在存在该成员的团队里停，避免误杀同名队员
    for (const team of this.teamManager.list()) {
      const member = team.members.get(name);
      if (!member) continue;

      if (!member.active) {
        return {
          output: `Teammate '${name}' in team '${team.name}' is not running, nothing to stop`,
          isError: false,
        };
      }
      await team.stopMember(name);
      return {
        output: `Teammate '${name}' in team '${team.name}' stopped.`,
        isError: false,
      };
    }

    return {
      output: `Error: teammate '${name}' not found. Known teammates: ${this.knownMembers()}`,
      isError: true,
    };
  }

  /** 把当前所有队员名列给模型，省得它照着记错的名字反复重试 */
  private knownMembers(): string {
    const names: string[] = [];
    for (const team of this.teamManager.list()) {
      for (const memberName of team.members.keys()) {
        names.push(memberName);
      }
    }
    return names.length > 0 ? names.join(", ") : "(none)";
  }
}
