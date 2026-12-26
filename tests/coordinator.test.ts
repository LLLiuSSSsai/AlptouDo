
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamManager } from "../src/teams/team.js";
import {
  isCoordinatorTool,
  coordinatorToolFilter,
  coordinatorActive,
} from "../src/teams/coordinator.js";
import { TaskStopTool } from "../src/teams/task-stop.js";
import { SyntheticOutputTool } from "../src/tools/synthetic-output.js";
import { coordinatorReminder } from "../src/prompt/coordinator.js";

// 团队目录是 <home>/.alptoudo/teams，测试里把主目录整个指到临时目录，
// 避免在真实的 ~/.alptoudo/teams 里留下残留。
// os.homedir() 在 Windows 上读 USERPROFILE，其余平台读 HOME，两个都设上。
let __origHome: string | undefined;
let __origUserProfile: string | undefined;
beforeEach(() => {
  __origHome = process.env.HOME;
  __origUserProfile = process.env.USERPROFILE;
  const tmp = mkdtempSync(join(tmpdir(), "alptoudo-home-"));
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
});
afterEach(() => {
  if (__origHome === undefined) delete process.env.HOME;
  else process.env.HOME = __origHome;
  if (__origUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = __origUserProfile;
});


const workDir = () => mkdtempSync(join(tmpdir(), "alptoudo-coord-"));
const ctx = { workDir: "." };

describe("coordinator tool set", () => {
  it("blocks tools that would flood the Lead's context with code", () => {
    for (const name of ["ReadFile", "WriteFile", "EditFile", "Glob", "Grep", "Bash"]) {
      expect(isCoordinatorTool(name)).toBe(false);
    }
  });

  it("blocks the shared task board, which belongs to teammates", () => {
    for (const name of ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"]) {
      expect(isCoordinatorTool(name)).toBe(false);
    }
  });

  it("allows the scheduling tools the Lead actually needs", () => {
    for (const name of ["Agent", "SendMessage", "TaskStop", "SyntheticOutput"]) {
      expect(isCoordinatorTool(name)).toBe(true);
    }
  });

  // TeamDelete 是拆除 Team 的唯一入口，而 coordinator 模式由「是否存在 Team」触发。
  // 挡掉它，Lead 建完 Team 就再也退不出 coordinator 模式。
  it("keeps TeamDelete so the Lead can leave coordinator mode", () => {
    expect(isCoordinatorTool("TeamDelete")).toBe(true);
  });

  it("narrows tools from the first turn once enabled", () => {
    const filter = coordinatorToolFilter(true);
    // 只看配置，不等团队建起来
    expect(filter("Bash")).toBe(false);
    expect(filter("ReadFile")).toBe(false);
    expect(filter("TeamCreate")).toBe(false);
    expect(filter("Agent")).toBe(true);
  });

  it("drops MCP tools too — their output is just as heavy", () => {
    expect(coordinatorToolFilter(true)("mcp__github__create_issue")).toBe(false);
  });

  // 调度指引和工具收窄必须同时生效：只收窄不给指引，
  // Lead 只会发现自己读不了文件，却不知道该派队员去读。
  it("keeps the guidance flag in step with the tool filter", () => {
    const filter = coordinatorToolFilter(true);
    expect(coordinatorActive(true)).toBe(true);
    expect(coordinatorActive(true)).toBe(!filter("Bash"));
  });

  it("stays off when the feature is disabled", () => {
    expect(coordinatorToolFilter(false)("Bash")).toBe(true);
    expect(coordinatorActive(false)).toBe(false);
  });

  // coordinator 模式下 TeamCreate 不在白名单里，Agent 工具会自己把团队建起来
  it("does not need TeamCreate, but keeps TeamDelete for teardown", () => {
    expect(isCoordinatorTool("TeamCreate")).toBe(false);
    expect(isCoordinatorTool("TeamDelete")).toBe(true);
  });
});

describe("TaskStop", () => {
  it("stops a running teammate", async () => {
    const mgr = new TeamManager(workDir());
    const team = mgr.create("squad");
    let cancelled = false;
    const member = team.addMember("scout");
    member.active = true;
    member.cancel = () => {
      cancelled = true;
    };

    const res = await new TaskStopTool(mgr).execute({ teammate: "scout" }, ctx);
    expect(res.isError).toBe(false);
    expect(cancelled).toBe(true);
    expect(member.active).toBe(false);
  });

  it("errors on an unknown teammate", async () => {
    const mgr = new TeamManager(workDir());
    mgr.create("squad");
    const res = await new TaskStopTool(mgr).execute({ teammate: "ghost" }, ctx);
    expect(res.isError).toBe(true);
  });

  // 已经停下的队员再停一次不该报错，避免模型拿着报错反复重试
  it("is not an error to stop an idle teammate", async () => {
    const mgr = new TeamManager(workDir());
    const team = mgr.create("squad");
    team.addMember("scout");
    const res = await new TaskStopTool(mgr).execute({ teammate: "scout" }, ctx);
    expect(res.isError).toBe(false);
    expect(res.output).toContain("nothing to stop");
  });
});

describe("SyntheticOutput", () => {
  it("returns plain strings untouched", async () => {
    const res = await new SyntheticOutputTool().execute({ output: "done" }, ctx);
    expect(res.output).toBe("done");
    expect(res.isError).toBe(false);
  });

  it("serializes objects as JSON", async () => {
    const res = await new SyntheticOutputTool().execute(
      { output: { status: "ok", count: 2 } },
      ctx
    );
    expect(JSON.parse(res.output)).toEqual({ status: "ok", count: 2 });
  });

  it("rejects output whose shape does not match the schema", async () => {
    const tool = new SyntheticOutputTool({ type: "object", required: ["status"] });
    const res = await tool.execute({ output: { other: 1 } }, ctx);
    expect(res.isError).toBe(true);
    expect(res.output).toContain("status");
  });

  it("rejects a wrong top-level type", async () => {
    const tool = new SyntheticOutputTool({ type: "array" });
    const res = await tool.execute({ output: { a: 1 } }, ctx);
    expect(res.isError).toBe(true);
  });
});

describe("coordinator prompt", () => {
  // 指引描述的回传格式必须和 drainLeads 真正投递的一致，
  // 否则 Lead 会照着一个不存在的字段去找队员名。
  it("matches the notification format the system actually sends", () => {
    const p = coordinatorReminder(1);
    expect(p).toContain("<team-notification");
    expect(p).toContain("from=");
    expect(p).not.toContain("<task_id>");
  });

  // 这份指引 8KB 出头，system-reminder 是逐条追加的，
  // 每轮原样重发会把这个模式省下来的上下文又填回去。
  it("goes sparse after the first turn", () => {
    const full = coordinatorReminder(1);
    const second = coordinatorReminder(2);
    expect(second.length).toBeLessThan(full.length);
    for (const must of ["cannot read files", "TaskStop", "from="]) {
      expect(second).toContain(must);
    }
    // 长会话里要周期性复述全文，避免彻底漂移
    const repeats = [...Array(11).keys()].map((i) => coordinatorReminder(i + 2));
    expect(repeats.some((r) => r === full)).toBe(true);
  });

  // alptoudo 的内建类型是 general-purpose / plan / explore，没有 worker
  it("does not reference a subagent_type that doesn't exist", () => {
    const p = coordinatorReminder(1);
    expect(p).not.toContain('subagent_type: "worker"');
    expect(p).not.toContain("subagent_type `worker`");
  });

  // 提示词列出的工具必须就是白名单放行的那几个
  it("lists exactly the whitelisted tools", () => {
    const p = coordinatorReminder(1);
    const section = p.slice(p.indexOf("## 2. Your Tools"), p.indexOf("### Worker Results"));
    for (const name of ["Agent", "SendMessage", "TaskStop", "SyntheticOutput", "TeamDelete"]) {
      expect(section).toContain(`**${name}**`);
    }
    for (const name of ["ReadFile", "Bash", "Grep", "TaskCreate", "TeamCreate"]) {
      expect(section).not.toContain(`**${name}**`);
    }
  });
});
