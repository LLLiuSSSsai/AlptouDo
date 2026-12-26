
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TeamManager } from "../src/teams/team.js";
import { readTeamFile, teamDir, teamsBaseDir } from "../src/teams/team-file.js";

// 团队目录是 <home>/.alptoudo/teams，把主目录整个指到临时目录，
// 避免在真实的 ~/.alptoudo/teams 里留下残留。
// os.homedir() 在 Windows 上读 USERPROFILE，其余平台读 HOME，两个都设上。
let origHome: string | undefined;
let origUserProfile: string | undefined;

beforeEach(() => {
  origHome = process.env.HOME;
  origUserProfile = process.env.USERPROFILE;
  const tmp = mkdtempSync(join(tmpdir(), "alptoudo-home-"));
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
});

afterEach(() => {
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = origUserProfile;
});

const workDir = () => mkdtempSync(join(tmpdir(), "alptoudo-work-"));

describe("团队配置落盘", () => {
  test("写盘后可以被新的 TeamManager 读回来", () => {
    const mgr = new TeamManager(workDir());
    const team = mgr.create("Refactor Auth", "in-process", {
      leadAgentId: "lead",
      description: "重构认证模块",
    });
    team.addMember("alice");
    team.setMemberMeta("alice", {
      agentType: "worker",
      model: "claude-sonnet-4-6",
      worktreePath: "/tmp/wt/alice",
    });

    // 换一个全新的 manager，模拟队员进程或下一次会话
    const fresh = new TeamManager(workDir());
    const got = fresh.get("Refactor Auth");

    expect(got).toBeDefined();
    expect(got!.leadAgentId).toBe("lead");
    expect(got!.description).toBe("重构认证模块");

    const m = got!.getMember("alice");
    expect(m).toBeDefined();
    expect(m!.agentType).toBe("worker");
    expect(m!.model).toBe("claude-sonnet-4-6");
    expect(m!.worktreePath).toBe("/tmp/wt/alice");
  });

  test("团队目录名做过 slug 化", () => {
    const mgr = new TeamManager(workDir());
    mgr.create("Refactor Auth!", "tmux", { leadAgentId: "lead" });

    const expected = join(teamsBaseDir(), "refactor-auth-", "config.json");
    expect(existsSync(expected)).toBe(true);
  });

  test("拆团队会清掉整个团队目录", async () => {
    const mgr = new TeamManager(workDir());
    mgr.create("gone", "in-process", { leadAgentId: "lead" });
    expect(existsSync(teamDir("gone"))).toBe(true);

    await mgr.delete("gone");
    expect(existsSync(teamDir("gone"))).toBe(false);
    expect(new TeamManager(workDir()).get("gone")).toBeUndefined();
  });

  test("不存在的团队返回 undefined", () => {
    expect(new TeamManager(workDir()).get("never-existed")).toBeUndefined();
  });

  test("成员的活跃状态会写进配置", async () => {
    const mgr = new TeamManager(workDir());
    const team = mgr.create("t", "in-process", { leadAgentId: "lead" });
    team.addMember("bob");
    await team.stopMember("bob");

    const tf = readTeamFile("t");
    expect(tf).not.toBeNull();
    expect(tf!.members).toHaveLength(1);
    expect(tf!.members[0]!.isActive).toBe(false);
  });
});
