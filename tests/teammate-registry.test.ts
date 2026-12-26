
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTeammateRegistry, parseTeammateFlags } from "../src/teammate.js";
import { SkillCatalog } from "../src/skills/catalog.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { Tool } from "../src/tools/types.js";
import { ALL_AGENT_DISALLOWED_TOOLS, TEAMMATE_DISALLOWED_TOOLS } from "../src/agents/tool-filter.js";

// 团队目录是 <home>/.alptoudo/teams，测试里把主目录整个指到临时目录，
// 避免在真实的 ~/.alptoudo/teams 里留下残留。
// os.homedir() 在 Windows 上读 USERPROFILE，其余平台读 HOME，两个都设上。
let __origHome: string | undefined;
let __origUserProfile: string | undefined;
let workDir: string;

beforeEach(() => {
  __origHome = process.env.HOME;
  __origUserProfile = process.env.USERPROFILE;
  workDir = mkdtempSync(join(tmpdir(), "alptoudo-teammate-"));
  process.env.HOME = workDir;
  process.env.USERPROFILE = workDir;
});

afterEach(() => {
  process.env.HOME = __origHome;
  process.env.USERPROFILE = __origUserProfile;
});

describe("队友 worker 工具集", () => {
  // 队友进程自己组装工具集，和进程内队员那份很容易各改各的，所以这里把清单钉死：
  // 协作工具必须在，团队管理和子 Agent 必须不在。
  it("带上协作工具，不带团队管理和子 Agent", async () => {
    const catalog = new SkillCatalog();
    const registry = await buildTeammateRegistry({
      workDir,
      teamName: "alpha",
      memberName: "ann",
      catalog,
      skillHost: { activateSkill: () => {} },
      mcpServers: [],
    });
    const names = new Set(registry.listTools().map((t) => t.name));

    // 干活的工具、通用能力，以及队友之间协作要用的消息和共享任务板
    for (const name of [
      "ReadFile", "WriteFile", "EditFile", "Bash", "Glob", "Grep",
      "ToolSearch", "SyntheticOutput", "EnterWorktree", "ExitWorktree",
      "SendMessage", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate",
    ]) {
      expect(names.has(name)).toBe(true);
    }

    // 派人和建团队是 Lead 的职责，队友拿不到
    for (const name of ["Agent", "TeamCreate", "TeamDelete"]) {
      expect(names.has(name)).toBe(false);
    }
  });

  // 任务板按团队名解析，spawn 时必须把团队名传进 worker 进程
  it("解析 --team-name", () => {
    const args = parseTeammateFlags([
      "--teammate",
      "--team-dir", join(workDir, "alpha"),
      "--team-name", "alpha",
      "--member-name", "ann",
      "--task", "干活",
    ]);
    expect(args?.teamName).toBe("alpha");
    expect(args?.memberName).toBe("ann");
  });

  // 没带 --team-name 的旧格式，从邮箱目录名兜底推出团队名
  it("缺 --team-name 时从目录名兜底", () => {
    const args = parseTeammateFlags([
      "--teammate",
      "--team-dir", join(workDir, "beta"),
      "--member-name", "bob",
      "--task", "干活",
    ]);
    expect(args?.teamName).toBe("beta");
  });
});

describe("进程内队友工具过滤", () => {
  // 进程内队友从 Lead 的注册表复制而来，复制时要挡掉两类：任何子 Agent 都不该有的，
  // 以及团队成员管理工具。
  it("挡掉子 Agent 与团队管理工具", () => {
    const stub = (name: string): Tool => ({
      name,
      description: name,
      category: "read",
      schema: () => ({ name }),
      execute: async () => ({ output: "", isError: false }),
    });

    const parent = new ToolRegistry();
    for (const n of ["ReadFile", "Bash", "EditFile", "Agent", "TeamCreate", "TeamDelete"]) {
      parent.register(stub(n));
    }

    // 复刻 runAsTeammate 里的复制逻辑
    const teammate = new ToolRegistry();
    for (const tool of parent.listTools()) {
      if (ALL_AGENT_DISALLOWED_TOOLS.has(tool.name)) continue;
      if (TEAMMATE_DISALLOWED_TOOLS.has(tool.name)) continue;
      teammate.register(tool);
    }
    const names = new Set(teammate.listTools().map((t) => t.name));

    for (const n of ["Agent", "TeamCreate", "TeamDelete"]) {
      expect(names.has(n)).toBe(false);
    }
    for (const n of ["ReadFile", "Bash", "EditFile"]) {
      expect(names.has(n)).toBe(true);
    }
  });
});
