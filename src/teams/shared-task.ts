
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";

/** 团队共享任务板上的一条任务，带依赖关系（blocks / blockedBy）和归属（assignee）。 */
export interface SharedTask {
  id: string;
  title: string;
  description: string;
  status: string; // pending | in_progress | completed | blocked
  assignee: string;
  blocks: string[];
  blockedBy: string[];
  createdBy: string;
}

/** tasks.json 的整体结构：下一个可用 id + 任务列表。 */
interface StoreData {
  next_id: number;
  tasks: SerializedTask[];
}

/** 落盘用的任务结构，字段名与其它语言版本保持一致（snake_case）。 */
interface SerializedTask {
  id: string;
  title: string;
  description: string;
  status: string;
  assignee: string;
  blocks: string[];
  blocked_by: string[];
  created_by: string;
}

export interface TaskUpdateFields {
  status?: string;
  assignee?: string;
  description?: string;
  addBlocks?: string[];
  addBlockedBy?: string[];
}

/**
 * 共享任务库：以 JSON 文件（tasks.json）落盘，供同一团队的所有成员读写。
 * 每次读操作前先重新加载文件，保证跨进程的队友能拿到最新数据。
 */
export class SharedTaskStore {
  private path: string;
  private nextId = 1;
  private tasks: SharedTask[] = [];

  constructor(path: string) {
    this.path = path;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    try {
      const data = JSON.parse(readFileSync(this.path, "utf-8")) as StoreData;
      this.nextId = data.next_id > 0 ? data.next_id : 1;
      this.tasks = (data.tasks ?? []).map((t) => ({
        id: t.id,
        title: t.title,
        description: t.description ?? "",
        status: t.status ?? "pending",
        assignee: t.assignee ?? "",
        blocks: t.blocks ?? [],
        blockedBy: t.blocked_by ?? [],
        createdBy: t.created_by ?? "",
      }));
    } catch {
      // 读取失败时保持内存现状，不影响主流程
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const data: StoreData = {
      next_id: this.nextId,
      tasks: this.tasks.map((t) => ({
        id: t.id,
        title: t.title,
        description: t.description,
        status: t.status,
        assignee: t.assignee,
        blocks: t.blocks,
        blocked_by: t.blockedBy,
        created_by: t.createdBy,
      })),
    };
    writeFileSync(this.path, JSON.stringify(data, null, 2), "utf-8");
  }

  /** 创建一条共享任务，返回新任务。 */
  create(
    title: string,
    description = "",
    assignee = "",
    blocks: string[] = [],
    blockedBy: string[] = [],
    createdBy = "",
  ): SharedTask {
    const task: SharedTask = {
      id: String(this.nextId++),
      title,
      description,
      status: "pending",
      assignee,
      blocks: [...blocks],
      blockedBy: [...blockedBy],
      createdBy,
    };
    this.tasks.push(task);
    this.save();
    return task;
  }

  /** 按 id 获取任务；读前先 reload 拿最新。找不到返回 undefined。 */
  get(id: string): SharedTask | undefined {
    this.load();
    return this.tasks.find((t) => t.id === id);
  }

  /** 列出任务，可选按状态、归属人过滤。 */
  listTasks(status?: string, assignee?: string): SharedTask[] {
    this.load();
    return this.tasks.filter((t) => {
      if (status && t.status !== status) return false;
      if (assignee && t.assignee !== assignee) return false;
      return true;
    });
  }

  /**
   * 更新任务字段；addBlocks / addBlockedBy 追加依赖（去重）。
   * 任务不存在返回 undefined。
   */
  update(id: string, fields: TaskUpdateFields): SharedTask | undefined {
    this.load();
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return undefined;
    if (fields.status !== undefined) task.status = fields.status;
    if (fields.assignee !== undefined) task.assignee = fields.assignee;
    if (fields.description !== undefined) task.description = fields.description;
    for (const b of fields.addBlocks ?? []) {
      if (!task.blocks.includes(b)) task.blocks.push(b);
    }
    for (const b of fields.addBlockedBy ?? []) {
      if (!task.blockedBy.includes(b)) task.blockedBy.push(b);
    }
    this.save();
    return task;
  }

  /** 清空任务库并落盘，用于新建团队时初始化。 */
  initEmpty(): void {
    this.tasks = [];
    this.nextId = 1;
    this.save();
  }
}
