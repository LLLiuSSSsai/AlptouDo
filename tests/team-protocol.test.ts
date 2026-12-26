
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TeamManager } from "../src/teams/team.js";
import { SendMessageTool } from "../src/teams/tools.js";

import type { FileMailMessage } from "../src/teams/file-mailbox.js";
import {
  MSG_PLAN_APPROVAL_REQUEST,
  MSG_PLAN_APPROVAL_RESPONSE,
  MSG_SHUTDOWN_REQUEST,
  MSG_SHUTDOWN_RESPONSE,
  approved,
  isShutdownRequest,
  newRequestId,
  planApprovalRequest,
  planApprovalResponse,
  shutdownRequest,
  shutdownResponse,
} from "../src/teams/protocol.js";

const plain = (from: string, text: string): FileMailMessage => ({
  from,
  text,
  timestamp: new Date().toISOString(),
});

describe("关闭协商", () => {
  test("关闭请求能被识别", () => {
    const req = shutdownRequest("lead", "收工");
    expect(req.type).toBe(MSG_SHUTDOWN_REQUEST);
    expect(req.requestId).toBeTruthy();
    expect(isShutdownRequest(req)).toBe(true);

    // 纯文本前缀同样要认，窗格队友可能是旧版本进程
    expect(isShutdownRequest(plain("lead", "[shutdown] stop"))).toBe(true);
    expect(isShutdownRequest(plain("lead", "继续改 auth 模块"))).toBe(false);
  });

  test("应答带回请求标识与表态", () => {
    const req = shutdownRequest("lead", "收工");
    const yes = shutdownResponse("alice", req.requestId!, true, "done");
    expect(approved(yes)).toBe(true);
    expect(yes.requestId).toBe(req.requestId!);
    expect(yes.type).toBe(MSG_SHUTDOWN_RESPONSE);

    const no = shutdownResponse("alice", req.requestId!, false, "还在跑测试");
    expect(approved(no)).toBe(false);

    // 没表态时按不同意处理，不能当成点头
    expect(approved(plain("alice", ""))).toBe(false);
  });
});

describe("计划审批", () => {
  test("一来一回", () => {
    const req = planApprovalRequest("alice", "1. 先读 auth 包\n2. 抽出接口");
    expect(req.type).toBe(MSG_PLAN_APPROVAL_REQUEST);
    expect(req.text).toContain("抽出接口");

    const rej = planApprovalResponse("lead", req.requestId!, false, "别动 handler 层");
    expect(approved(rej)).toBe(false);
    expect(rej.text).toBe("别动 handler 层");
    expect(rej.requestId).toBe(req.requestId!);
  });
});

describe("序列化", () => {
  test("字段能穿过一次序列化", () => {
    const req = shutdownRequest("lead", "收工");
    const resp = shutdownResponse("alice", req.requestId!, false, "还没跑完");
    const got = JSON.parse(JSON.stringify(resp)) as FileMailMessage;

    expect(got.type).toBe(MSG_SHUTDOWN_RESPONSE);
    expect(got.requestId).toBe(req.requestId!);
    expect(got.approve).toBe(false);
  });

  test("请求标识不重复", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(newRequestId());
    expect(seen.size).toBe(200);
  });
});

// 团队目录落在 <home>/.alptoudo/teams，测试里把主目录整个指到临时目录，
// 免得在真实的 ~/.alptoudo/teams 里留残留。
describe("SendMessage 投递结构化消息", () => {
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

  const setup = () => {
    const mgr = new TeamManager(mkdtempSync(join(tmpdir(), "alptoudo-team-")));
    const team = mgr.create("squad");
    team.addMember("alice");
    return { mgr, team };
  };

  test("批复带着请求标识和表态送到队友信箱", async () => {
    const { mgr, team } = setup();
    const tool = new SendMessageTool(mgr, "lead");

    const res = await tool.execute({
      to: "alice",
      content: "别动 handler 层",
      type: MSG_PLAN_APPROVAL_RESPONSE,
      request_id: "req-abc",
      approve: false,
    });
    expect(res.isError).toBe(false);

    const [msg] = team.getMember("alice")!.mailbox.receiveSync();
    expect(msg.type).toBe(MSG_PLAN_APPROVAL_RESPONSE);
    expect(msg.requestId).toBe("req-abc");
    expect(msg.approve).toBe(false);
    expect(msg.text).toBe("别动 handler 层");
  });

  test("关闭请求带上可回执的请求标识", async () => {
    const { mgr, team } = setup();
    const tool = new SendMessageTool(mgr, "lead");

    await tool.execute({
      to: "alice",
      content: "收工",
      type: MSG_SHUTDOWN_REQUEST,
    });

    const [msg] = team.getMember("alice")!.mailbox.receiveSync();
    expect(isShutdownRequest(msg)).toBe(true);
    expect(msg.requestId).toBeTruthy();
  });

  test("批复缺请求标识或表态时报错，不投递", async () => {
    const { mgr, team } = setup();
    const tool = new SendMessageTool(mgr, "lead");

    const res = await tool.execute({
      to: "alice",
      content: "ok",
      type: MSG_PLAN_APPROVAL_RESPONSE,
      approve: true,
    });
    expect(res.isError).toBe(true);
    expect(team.getMember("alice")!.mailbox.receiveSync()).toHaveLength(0);
  });
});
