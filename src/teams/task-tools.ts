
import type { Tool, ToolResult } from "../tools/types.js";
import { strArg } from "../tools/types.js";
import type { TeamManager } from "./team.js";

// 团队共享任务板工具：TaskCreate / TaskGet / TaskList / TaskUpdate。
// 这四个工具都挂在同一个团队的 SharedTaskStore 上，队友之间共享同一份任务列表。

const VALID_STATUSES = new Set(["pending", "in_progress", "completed", "blocked"]);

function obj(props: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: "object", properties: props, required };
}

/** 从工具参数里安全地取字符串数组。 */
function strList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  return [];
}

export class TaskCreateTool implements Tool {
  name = "TaskCreate";
  description =
    "Create a shared task in the team's task board. Supports dependency tracking with blocks/blocked_by fields.";
  category = "command" as const;
  constructor(
    private mgr: TeamManager,
    private teamName: string,
    private agentName = "",
  ) {}
  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: obj(
        {
          title: { type: "string", description: "Short task title" },
          description: { type: "string", description: "Optional task details" },
          assignee: { type: "string", description: "Teammate name to assign this task to" },
          blocks: { type: "array", items: { type: "string" }, description: "IDs of tasks that this task blocks" },
          blocked_by: { type: "array", items: { type: "string" }, description: "IDs of tasks that block this task" },
        },
        ["title"],
      ),
    };
  }
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const title = strArg(args, "title");
    if (!title) return { output: "Error: 'title' is required", isError: true };
    const store = this.mgr.getTaskStore(this.teamName);
    if (!store) return { output: `Task store not found for team '${this.teamName}'`, isError: true };
    const task = store.create(
      title,
      strArg(args, "description"),
      strArg(args, "assignee"),
      strList(args["blocks"]),
      strList(args["blocked_by"]),
      this.agentName,
    );
    return {
      output:
        `Task created:\n  ID: ${task.id}\n  Title: ${task.title}\n  Status: ${task.status}\n` +
        `  Assignee: ${task.assignee || "(unassigned)"}`,
      isError: false,
    };
  }
}

export class TaskGetTool implements Tool {
  name = "TaskGet";
  description = "Get details of a shared task by ID, including dependency information.";
  category = "read" as const;
  constructor(
    private mgr: TeamManager,
    private teamName: string,
  ) {}
  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: obj({ task_id: { type: "string", description: "ID of the task to fetch" } }, ["task_id"]),
    };
  }
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const taskId = strArg(args, "task_id");
    if (!taskId) return { output: "Error: 'task_id' is required", isError: true };
    const store = this.mgr.getTaskStore(this.teamName);
    if (!store) return { output: `Task store not found for team '${this.teamName}'`, isError: true };
    const task = store.get(taskId);
    if (!task) return { output: `Task '${taskId}' not found`, isError: true };
    const lines = [
      `Task ${task.id}:`,
      `  Title:      ${task.title}`,
      `  Status:     ${task.status}`,
      `  Assignee:   ${task.assignee || "(unassigned)"}`,
      `  Created by: ${task.createdBy || "(unknown)"}`,
    ];
    if (task.description) lines.push(`  Description: ${task.description}`);
    if (task.blocks.length) lines.push(`  Blocks:     ${task.blocks.join(", ")}`);
    if (task.blockedBy.length) lines.push(`  Blocked by: ${task.blockedBy.join(", ")}`);
    return { output: lines.join("\n"), isError: false };
  }
}

export class TaskListTool implements Tool {
  name = "TaskList";
  description =
    "List all shared tasks in the team's task board. Optionally filter by status (pending/in_progress/completed/blocked) or assignee.";
  category = "read" as const;
  constructor(
    private mgr: TeamManager,
    private teamName: string,
  ) {}
  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: obj(
        {
          status: { type: "string", description: "Filter by status" },
          assignee: { type: "string", description: "Filter by assignee name" },
        },
        [],
      ),
    };
  }
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const store = this.mgr.getTaskStore(this.teamName);
    if (!store) return { output: `Task store not found for team '${this.teamName}'`, isError: true };
    const status = strArg(args, "status") || undefined;
    const assignee = strArg(args, "assignee") || undefined;
    const tasks = store.listTasks(status, assignee);
    if (tasks.length === 0) {
      const filters: string[] = [];
      if (status) filters.push(`status=${status}`);
      if (assignee) filters.push(`assignee=${assignee}`);
      const suffix = filters.length ? ` (filters: ${filters.join(", ")})` : "";
      return { output: `No tasks found${suffix}`, isError: false };
    }
    const icons: Record<string, string> = {
      pending: "○",
      in_progress: "◐",
      completed: "●",
      blocked: "✕",
    };
    const lines = [`Tasks (${tasks.length}):`];
    for (const t of tasks) {
      const icon = icons[t.status] ?? "?";
      const assigneeStr = t.assignee ? ` [${t.assignee}]` : "";
      const deps = t.blockedBy.length ? ` (blocked by: ${t.blockedBy.join(", ")})` : "";
      lines.push(`  ${icon} [${t.id}] ${t.title}${assigneeStr}${deps}`);
    }
    return { output: lines.join("\n"), isError: false };
  }
}

export class TaskUpdateTool implements Tool {
  name = "TaskUpdate";
  description =
    "Update a shared task's status, assignee, description, or dependencies. Use add_blocks/add_blocked_by to add dependency relations.";
  category = "command" as const;
  constructor(
    private mgr: TeamManager,
    private teamName: string,
  ) {}
  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: obj(
        {
          task_id: { type: "string", description: "ID of the task to update" },
          status: { type: "string", description: "New status: pending/in_progress/completed/blocked" },
          assignee: { type: "string", description: "Teammate name to assign" },
          description: { type: "string", description: "New description" },
          add_blocks: { type: "array", items: { type: "string" }, description: "Task IDs to add to the blocks list" },
          add_blocked_by: { type: "array", items: { type: "string" }, description: "Task IDs to add to the blocked_by list" },
        },
        ["task_id"],
      ),
    };
  }
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const taskId = strArg(args, "task_id");
    if (!taskId) return { output: "Error: 'task_id' is required", isError: true };
    const status = strArg(args, "status");
    if (status && !VALID_STATUSES.has(status)) {
      return {
        output: `Invalid status '${status}'. Must be one of: blocked, completed, in_progress, pending`,
        isError: true,
      };
    }
    const store = this.mgr.getTaskStore(this.teamName);
    if (!store) return { output: `Task store not found for team '${this.teamName}'`, isError: true };

    const changes: string[] = [];
    const fields: {
      status?: string;
      assignee?: string;
      description?: string;
      addBlocks?: string[];
      addBlockedBy?: string[];
    } = {};
    if (status) {
      fields.status = status;
      changes.push(`status → ${status}`);
    }
    if (typeof args["assignee"] === "string") {
      fields.assignee = args["assignee"] as string;
      changes.push(`assignee → ${fields.assignee || "(unassigned)"}`);
    }
    if (typeof args["description"] === "string") {
      fields.description = args["description"] as string;
      changes.push("description updated");
    }
    const addBlocks = strList(args["add_blocks"]);
    if (addBlocks.length) {
      fields.addBlocks = addBlocks;
      changes.push(`blocks += ${addBlocks.join(", ")}`);
    }
    const addBlockedBy = strList(args["add_blocked_by"]);
    if (addBlockedBy.length) {
      fields.addBlockedBy = addBlockedBy;
      changes.push(`blocked_by += ${addBlockedBy.join(", ")}`);
    }

    const task = store.update(taskId, fields);
    if (!task) return { output: `Task '${taskId}' not found`, isError: true };
    return {
      output: `Task ${task.id} updated: ${changes.length ? changes.join("; ") : "no changes"}`,
      isError: false,
    };
  }
}
