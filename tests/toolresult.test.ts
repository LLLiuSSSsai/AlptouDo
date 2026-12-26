
import { describe, it, expect } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultBlock } from "../src/conversation/conversation.js";
import { applyBudget, isSpillReadback, persistLargeResult } from "../src/toolresult/budget.js";

function batch(...sizes: number[]): ToolResultBlock[] {
  return sizes.map((n, i) => ({
    toolUseId: `t${i + 1}`,
    content: "x".repeat(n),
    isError: false,
  }));
}

function totalLen(rs: ToolResultBlock[]): number {
  return rs.reduce((sum, r) => sum + r.content.length, 0);
}

describe("toolresult budget", () => {
  it("leaves an under-limit batch untouched", () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-tr-"));
    const rs = batch(40000, 40000);

    applyBudget(rs, workDir, "s");

    expect(rs[0].content).toBe("x".repeat(40000));
    expect(rs[1].content).toBe("x".repeat(40000));
  });

  it("spills the largest results until aggregate is within limit", () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-tr-"));
    // 5 条合计 225K+1，只需溢写最大的 t3 即可回到限额内
    const rs = batch(45000, 45000, 45001, 45000, 45000);

    applyBudget(rs, workDir, "s");

    expect(totalLen(rs)).toBeLessThanOrEqual(200000);
    const replaced = rs.filter((r) => r.content.includes("<persisted-output>"));
    expect(replaced.length).toBe(1);
    expect(rs[2].content).toContain("<persisted-output>");
    // 溢写文件保存了完整内容
    const spilled = readFileSync(
      join(workDir, ".alptoudo", "sessions", "s", "tool-results", "t3.txt"),
      "utf-8"
    );
    expect(spilled.length).toBe(45001);
  });

  it("skips exempt ids and spills the next largest instead", () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-tr-"));
    const rs = batch(45000, 45000, 45001, 45000, 45000);

    applyBudget(rs, workDir, "s", new Set(["t3"]));

    expect(rs[2].content).toBe("x".repeat(45001));
    expect(totalLen(rs)).toBeLessThanOrEqual(200000);
  });

  it("accepts overage when everything is exempt", () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-tr-"));
    const rs = batch(105000, 105000);

    applyBudget(rs, workDir, "s", new Set(["t1", "t2"]));

    expect(rs[0].content).toBe("x".repeat(105000));
    expect(rs[1].content).toBe("x".repeat(105000));
  });

  it("produces byte-identical output for identical input", () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-tr-"));
    const rs1 = batch(45000, 45000, 45001, 45000, 45000);
    const rs2 = batch(45000, 45000, 45001, 45000, 45000);

    applyBudget(rs1, workDir, "s");
    applyBudget(rs2, workDir, "s");

    for (let i = 0; i < rs1.length; i++) {
      expect(rs2[i].content).toBe(rs1[i].content);
    }
  });

  it("is a no-op on an already-processed batch", () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-tr-"));
    const rs = batch(45000, 45000, 45001, 45000, 45000);
    applyBudget(rs, workDir, "s");
    const snapshot = rs.map((r) => r.content);

    applyBudget(rs, workDir, "s");

    expect(rs.map((r) => r.content)).toEqual(snapshot);
  });

  it("detects spill readbacks", () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-tr-"));
    const inside = join(workDir, ".alptoudo", "sessions", "s", "tool-results", "toolu_abc.txt");
    const outside = join(workDir, "main.ts");

    expect(isSpillReadback("ReadFile", { file_path: inside }, workDir, "s")).toBe(true);
    expect(isSpillReadback("ReadFile", { file_path: outside }, workDir, "s")).toBe(false);
    expect(isSpillReadback("Bash", { file_path: inside }, workDir, "s")).toBe(false);
    expect(isSpillReadback("ReadFile", {}, workDir, "s")).toBe(false);
  });

  it("persistLargeResult round-trips deterministically", () => {
    const workDir = mkdtempSync(join(tmpdir(), "alptoudo-tr-"));
    const content = "y".repeat(60000);

    const preview = persistLargeResult(workDir, "s", "t_big", content);

    expect(preview).toContain("<persisted-output>");
    expect(preview).toContain("已保存到");
    const spilled = readFileSync(
      join(workDir, ".alptoudo", "sessions", "s", "tool-results", "t_big.txt"),
      "utf-8"
    );
    expect(spilled.length).toBe(60000);
    // 再次调用（文件已存在）返回逐字节相同的预览
    expect(persistLargeResult(workDir, "s", "t_big", content)).toBe(preview);
  });
});
