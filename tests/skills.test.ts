
import { describe, it, expect } from "bun:test";
import { runInline } from "../src/skills/executor.js";
import type { Skill, SkillForkHost, SkillHost } from "../src/skills/skill.js";
import { LoadSkillTool } from "../src/skills/load-skill-tool.js";
import { SkillCatalog } from "../src/skills/catalog.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function makeHost() {
  const activated: [string, string][] = [];
  const host: SkillHost = {
    activateSkill: (n, b) => activated.push([n, b]),
  };
  return { host, activated };
}

function skill(body: string): Skill {
  return {
    meta: { name: "demo", description: "d" },
    body,
    sourceDir: "",
    isDirectory: false,
  };
}

describe("skills runInline", () => {
  it("substitutes $ARGUMENTS and activates the skill", () => {
    const { host, activated } = makeHost();
    const body = runInline(skill("Do $ARGUMENTS now."), "the thing", host);

    expect(body).toBe("Do the thing now.");
    expect(activated[0][0]).toBe("demo");
    expect(activated[0][1]).toBe("Do the thing now.");
  });

  it("appends a User Request fallback when there is no placeholder", () => {
    const { host } = makeHost();
    const body = runInline(skill("SOP body"), "extra context", host);
    expect(body).toContain("SOP body");
    expect(body).toContain("User Request: extra context");
  });
});

describe("LoadSkillTool fork mode", () => {
  function forkFixture(mode: "inline" | "fork") {
    const calls: string[] = [];
    const activated: string[] = [];
    const catalog = {
      get: () => ({
        meta: { name: "audit-deps", description: "d", mode },
        body: "Inspect package.json and flag risky pins.",
        sourceDir: "",
        isDirectory: false,
      }),
      list: () => [{ name: "audit-deps", description: "d" }],
    } as unknown as SkillCatalog;

    const host: SkillHost = { activateSkill: (n) => activated.push(n) };
    const forkHost: SkillForkHost = {
      activateSkill: (n) => activated.push(n),
      snapshotParentMessages: () => "",
      runSubAgent: async (prompt) => {
        calls.push(prompt);
        return "3 risky pins found";
      },
    };
    return { catalog, host, forkHost, calls, activated };
  }

  it("runs a fork skill in a sub-agent and keeps the SOP out of the main context", async () => {
    const { catalog, host, forkHost, calls, activated } = forkFixture("fork");
    const tool = new LoadSkillTool(catalog, host, forkHost);

    const res = await tool.execute({ name: "audit-deps" });

    expect(res.isError).toBe(false);
    expect(res.output).toBe("3 risky pins found");
    expect(res.output).not.toContain("Inspect package.json");
    expect(calls[0]).toContain("Inspect package.json");
    expect(activated).toHaveLength(0);
  });

  it("falls back to inline when no fork host is wired", async () => {
    const { catalog, host } = forkFixture("fork");
    const tool = new LoadSkillTool(catalog, host);

    const res = await tool.execute({ name: "audit-deps" });

    expect(res.isError).toBe(false);
    expect(res.output).toContain("Inspect package.json");
  });

  it("does not spawn a sub-agent for inline skills", async () => {
    const { catalog, host, forkHost, calls } = forkFixture("inline");
    const tool = new LoadSkillTool(catalog, host, forkHost);

    const res = await tool.execute({ name: "audit-deps" });

    expect(res.output).toContain("Inspect package.json");
    expect(calls).toHaveLength(0);
  });
});

describe("skill frontmatter mode resolution", () => {
  it("treats context: fork as mode: fork", () => {
    const dir = mkdtempSync(join(tmpdir(), "alptoudo-skill-"));
    const skillDir = join(dir, ".alptoudo", "skills", "audit-deps");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: audit-deps\ndescription: Audit dependencies\ncontext: fork\n---\n\nbody",
    );

    const catalog = new SkillCatalog();
    catalog.load(dir);

    expect(catalog.get("audit-deps")?.meta.mode).toBe("fork");
  });

  it("keeps an explicit mode over the legacy context field", () => {
    const dir = mkdtempSync(join(tmpdir(), "alptoudo-skill-"));
    const skillDir = join(dir, ".alptoudo", "skills", "audit-deps");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: audit-deps\ndescription: Audit\nmode: inline\ncontext: fork\n---\n\nbody",
    );

    const catalog = new SkillCatalog();
    catalog.load(dir);

    expect(catalog.get("audit-deps")?.meta.mode).toBe("inline");
  });
});
