
import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryExtractor } from "../src/memory/extractor.js";
import { MemoryManager } from "../src/memory/manager.js";
import type { LLMClient } from "../src/llm/client.js";
import type { StreamEvent } from "../src/llm/events.js";

class MockClient implements LLMClient {
  constructor(private text: string) {}
  async *stream(): AsyncGenerator<StreamEvent> {
    yield { type: "text_delta", text: this.text };
    yield { type: "stream_end", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } };
  }
}

describe("MemoryExtractor", () => {
  it("returns nothing when the model says NONE", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-mem-"));
    const saved = await new MemoryExtractor(new MockClient("NONE"), workDir).extract("conversation");
    expect(saved).toEqual([]);
  });
});

describe("MemoryManager 索引截断", () => {
  function seed(count: number, descLen: number, filler = "a"): string {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-cap-"));
    const dir = join(workDir, ".alptoudo", "memory");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < count; i++) {
      const name = `mem${String(i).padStart(4, "0")}`;
      writeFileSync(
        join(dir, `${name}.md`),
        `---\nname: ${name}\ndescription: ${filler.repeat(descLen)}\nmetadata:\n  type: project\n---\n\nbody\n`,
        "utf-8"
      );
    }
    return workDir;
  }

  it("条目不多时原样注入，不加警告", () => {
    const mgr = new MemoryManager(seed(3, 10));
    const out = mgr.buildSystemReminder();
    expect(out).toContain("Active memories:");
    expect(out).not.toContain("WARNING");
  });

  it("条目超过行数上限时截断并提示", () => {
    const mgr = new MemoryManager(seed(230, 10));
    const out = mgr.buildSystemReminder();
    expect(out).toContain("WARNING");
    expect(out).toContain("lines (limit: 200)");
    const body = out.split("\n\n> WARNING")[0]!.replace("Active memories:\n", "");
    expect(body.split("\n").length).toBe(200);
  });

  it("中文条目过长时按字节截断，不超出上限", () => {
    const mgr = new MemoryManager(seed(20, 800, "詳"));
    const out = mgr.buildSystemReminder();
    expect(out).toContain("WARNING");
    const body = out.split("\n\n> WARNING")[0]!.replace("Active memories:\n", "");
    expect(Buffer.byteLength(body, "utf-8")).toBeLessThanOrEqual(25_000);
    expect(body).not.toContain("\uFFFD");
  });
});
