
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamManager } from "../src/teams/team.js";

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

import {
  TeamCreateTool,
  SpawnTeammateTool,
  SendMessageTool,
  ListTeamsTool,
} from "../src/teams/tools.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const workDir = () => mkdtempSync(join(tmpdir(), "alptoudo-team-"));

describe("teams orchestration", () => {
  it("spawnTeammate runs the task and posts its result to the lead mailbox", async () => {
    const mgr = new TeamManager(workDir());
    const team = mgr.create("squad");
    team.spawnTeammate("scout", "find X", async (task) => `did: ${task}`);

    await wait(200);
    const drained = mgr.drainLeads();
    // The teammate sends an [idle] notification with its name after finishing
    expect(drained.some((d) => d.includes("scout") && d.includes("[idle]"))).toBe(true);
    // Drained messages are consumed.
    expect(mgr.drainLeads()).toEqual([]);
  });

  it("a failing teammate reports the error to the lead", async () => {
    const mgr = new TeamManager(workDir());
    mgr.create("squad").spawnTeammate("flaky", "boom", async () => {
      throw new Error("kaboom");
    });
    await wait(200);
    expect(mgr.drainLeads().some((d) => d.includes("failed"))).toBe(true);
  });

  it("coordination tools create, spawn, message, and list", async () => {
    const mgr = new TeamManager(workDir());

    expect((await new TeamCreateTool(mgr).execute({ team_name: "t1" })).output).toContain("created");

    const spawn = new SpawnTeammateTool(mgr, async (task) => `done:${task}`);
    const r = await spawn.execute({ team: "t1", name: "w1", task: "task A" });
    expect(r.isError).toBe(false);
    await wait(200);
    expect(mgr.drainLeads().some((d) => d.includes("w1") && d.includes("[idle]"))).toBe(true);

    // SendMessage to an existing member lands in that member's mailbox.
    const send = await new SendMessageTool(mgr).execute({ to: "w1", content: "hi" });
    expect(send.isError).toBe(false);
    expect(mgr.get("t1")!.getMember("w1")!.mailbox.receiveSync().map((m) => m.text)).toContain("hi");

    const list = await new ListTeamsTool(mgr).execute();
    expect(list.output).toContain("t1");
    expect(list.output).toContain("w1");
  });

  it("validates required args", async () => {
    const mgr = new TeamManager(workDir());
    expect((await new TeamCreateTool(mgr).execute({})).isError).toBe(true);
    expect((await new SpawnTeammateTool(mgr, async () => "x").execute({ team: "t" })).isError).toBe(true);
    expect((await new SendMessageTool(mgr).execute({ to: "a", content: "m" })).isError).toBe(true);
  });
});
