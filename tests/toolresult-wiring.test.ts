
import { describe, it, expect } from "bun:test";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent/agent.js";
import { ConversationManager } from "../src/conversation/conversation.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { PermissionChecker } from "../src/permissions/checker.js";
import type { LLMClient } from "../src/llm/client.js";
import type { StreamEvent, UsageInfo } from "../src/llm/events.js";
import type { Tool } from "../src/tools/types.js";

// 工具结果预算在 Agent 主循环里的接线测试：驱动完整主循环，
// 验证单条溢写、聚合溢写、回读豁免，以及进入对话历史的内容就是最终形态。

const USAGE: UsageInfo = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
const end = (reason = "end_turn"): StreamEvent => ({ type: "stream_end", stopReason: reason, usage: USAGE });

class MockClient implements LLMClient {
  calls = 0;
  constructor(private scripts: StreamEvent[][]) {}
  async *stream(): AsyncGenerator<StreamEvent> {
    const script = this.scripts[this.calls++] ?? [end()];
    for (const ev of script) yield ev;
  }
  setMaxOutputTokens(): void {}
}

function fixedTool(name: string, output: string): Tool {
  return {
    name,
    description: "fixed output",
    category: "read",
    schema: () => ({ name, description: "fixed", input_schema: { type: "object", properties: {} } }),
    execute: async () => ({ output, isError: false }),
  };
}

async function runAgent(client: LLMClient, workDir: string, tools: Tool[]) {
  const conv = new ConversationManager();
  conv.addUserMessage("go");
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  const agent = new Agent({
    client,
    registry,
    checker: new PermissionChecker(workDir, "bypassPermissions"),
    conversation: conv,
    workDir,
    sessionId: "wiring",
  });
  for await (const _ of agent.run()) {
    // drain
  }
  return conv;
}

function toolResultsMsg(conv: ConversationManager) {
  const msg = conv.getMessages().find((m) => m.toolResults && m.toolResults.length > 0);
  expect(msg).toBeDefined();
  return msg!;
}

const spillDirOf = (workDir: string) =>
  join(workDir, ".alptoudo", "sessions", "wiring", "tool-results");

describe("toolresult budget wiring", () => {
  it("spills a single oversized result at ingest", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-wire-"));
    const client = new MockClient([
      [{ type: "tool_call_complete", toolId: "t1", toolName: "BigTool", arguments: {} }, end("tool_use")],
      [{ type: "text_delta", text: "done" }, end()],
    ]);

    const conv = await runAgent(client, workDir, [fixedTool("BigTool", "x".repeat(60000))]);

    // 进历史的内容是预览，不是原文
    const tr = toolResultsMsg(conv).toolResults![0];
    expect(tr.content).toContain("<persisted-output>");
    // 溢写文件保存了完整原文
    const spilled = readFileSync(join(spillDirOf(workDir), "t1.txt"), "utf-8");
    expect(spilled.length).toBe(60000);
  });

  it("exempts readbacks of spill files", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-wire-"));
    const readbackPath = join(spillDirOf(workDir), "toolu_old.txt");
    const client = new MockClient([
      [
        { type: "tool_call_complete", toolId: "t_rb", toolName: "ReadFile", arguments: { file_path: readbackPath } },
        end("tool_use"),
      ],
      [{ type: "text_delta", text: "done" }, end()],
    ]);

    const conv = await runAgent(client, workDir, [fixedTool("ReadFile", "y".repeat(60000))]);

    // 回读结果豁免溢写：原文进历史，且没有生成新的溢写文件
    const tr = toolResultsMsg(conv).toolResults![0];
    expect(tr.content.length).toBe(60000);
    expect(existsSync(join(spillDirOf(workDir), "t_rb.txt"))).toBe(false);
  });

  it("spills only the largest result when the aggregate exceeds the budget", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-wire-"));
    const sizes: Record<string, number> = { T1: 45000, T2: 45000, T3: 45001, T4: 45000, T5: 45000 };
    const calls: StreamEvent[] = Object.keys(sizes).map((name) => ({
      type: "tool_call_complete",
      toolId: "t" + name.slice(1).toLowerCase(),
      toolName: name,
      arguments: {},
    }));
    const client = new MockClient([[...calls, end("tool_use")], [{ type: "text_delta", text: "done" }, end()]]);
    const toolsList = Object.entries(sizes).map(([name, n]) => fixedTool(name, "z".repeat(n)));

    const conv = await runAgent(client, workDir, toolsList);

    const msg = toolResultsMsg(conv);
    const total = msg.toolResults!.reduce((sum, r) => sum + r.content.length, 0);
    expect(total).toBeLessThanOrEqual(200000);
    const previews = msg.toolResults!.filter((r) => r.content.includes("<persisted-output>"));
    expect(previews.length).toBe(1);
    const t3 = msg.toolResults!.find((r) => r.toolUseId === "t3")!;
    expect(t3.content).toContain("<persisted-output>");
  });
});
