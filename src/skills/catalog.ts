
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import yaml from "js-yaml";
import type { Skill, SkillMeta } from "./skill.js";
import { loadBuiltins } from "./builtins.js";

/** 内部存储的 skill 附带源文件路径和加载时间戳，用于热重载 */
interface CatalogEntry {
  skill: Skill;
  /** SKILL.md 的绝对路径，用于热重载时重新读取 */
  filePath: string;
  /** 上次加载时文件的修改时间（ms），0 表示内嵌 skill 无需重载 */
  loadedMtimeMs: number;
}

export class SkillCatalog {
  private entries = new Map<string, CatalogEntry>();
  private workDir = "";
  private dirModTimes = new Map<string, number>();

  load(workDir: string): void {
    this.workDir = workDir;
    // 三层加载，后面的覆盖前面的同名 skill：
    // Tier 1: 内置 skill（当前为空）
    for (const skill of loadBuiltins()) {
      this.entries.set(skill.meta.name, {
        skill,
        filePath: "",
        loadedMtimeMs: 0,
      });
    }

    // Tier 2: 用户全局 ~/.alptoudo/skills/
    // Tier 3: 项目级 $workDir/.alptoudo/skills/（最高优先级）
    const dirs = [
      join(homedir(), ".alptoudo", "skills"),
      join(workDir, ".alptoudo", "skills"),
    ];

    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      this.scanDirectory(dir);
    }

    this.snapshotDirModTimes();
  }

  /**
   * 检查 skill 目录的 modtime 是否变化（新增或删除了 skill）。
   * 已有 skill 的文件编辑由 get() 的按需重读处理。
   */
  needsReload(): boolean {
    for (const [dir, recorded] of this.dirModTimes) {
      try {
        const current = statSync(dir).mtimeMs;
        if (current !== recorded) return true;
      } catch {
        if (recorded !== 0) return true;
      }
    }
    const dirs = this.skillDirPaths();
    for (const dir of dirs) {
      if (!this.dirModTimes.has(dir)) {
        try {
          statSync(dir);
          return true;
        } catch {
          // 目录仍不存在
        }
      }
    }
    return false;
  }

  reload(): void {
    this.entries.clear();
    this.load(this.workDir);
  }

  private snapshotDirModTimes(): void {
    this.dirModTimes.clear();
    for (const dir of this.skillDirPaths()) {
      try {
        this.dirModTimes.set(dir, statSync(dir).mtimeMs);
      } catch {
        this.dirModTimes.set(dir, 0);
      }
    }
  }

  private skillDirPaths(): string[] {
    return [
      join(homedir(), ".alptoudo", "skills"),
      ...(this.workDir ? [join(this.workDir, ".alptoudo", "skills")] : []),
    ];
  }

  private scanDirectory(dir: string): void {
    let dirEntries: string[];
    try {
      dirEntries = readdirSync(dir);
    } catch {
      return;
    }

    for (const entry of dirEntries) {
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);

      if (stat.isDirectory()) {
        const skillFile = join(fullPath, "SKILL.md");
        if (existsSync(skillFile)) {
          this.loadSkill(skillFile, fullPath, true);
        }
      } else if (entry.endsWith(".md") && entry !== "SKILL.md") {
        this.loadSkill(fullPath, dir, false);
      }
    }
  }

  private loadSkill(filePath: string, sourceDir: string, isDirectory: boolean): void {
    try {
      const raw = readFileSync(filePath, "utf-8");
      const parsed = parseSkillFile(raw);
      if (!parsed) return;

      const skill: Skill = {
        meta: parsed.meta,
        body: parsed.body,
        sourceDir,
        isDirectory,
      };

      // 记录文件修改时间，用于后续热重载检测
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(filePath).mtimeMs;
      } catch {
        // 无法获取时间戳时不影响加载
      }

      this.entries.set(skill.meta.name, {
        skill,
        filePath,
        loadedMtimeMs: mtimeMs,
      });
    } catch {
      // 跳过无效 skill
    }
  }

  list(): SkillMeta[] {
    return [...this.entries.values()].map((e) => e.skill.meta);
  }

  /**
   * 获取 skill，支持热重载：如果磁盘文件已被修改，自动重新读取。
   * 每次调用时重新读取 body（热重载），
   * 读取失败时保留已缓存的 body。
   */
  get(name: string): Skill | undefined {
    const entry = this.entries.get(name);
    if (!entry) return undefined;

    // 尝试热重载：检查文件是否已修改
    if (entry.filePath && entry.loadedMtimeMs > 0) {
      try {
        const currentMtime = statSync(entry.filePath).mtimeMs;
        if (currentMtime > entry.loadedMtimeMs) {
          // 文件已修改，重新读取
          const raw = readFileSync(entry.filePath, "utf-8");
          const parsed = parseSkillFile(raw);
          if (parsed) {
            entry.skill = {
              meta: parsed.meta,
              body: parsed.body,
              sourceDir: entry.skill.sourceDir,
              isDirectory: entry.skill.isDirectory,
            };
            entry.loadedMtimeMs = currentMtime;
          }
          // 解析失败时保留已缓存版本，一次写坏的文件不该让技能凭空消失
        }
      } catch {
        // 读取失败时保留已缓存版本
      }
    }

    return entry.skill;
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }
}

/**
 * 归一化执行模式。
 *
 * 另一些 Agent 生态用 `context: fork` 表达「隔离执行」，和这里的 `mode: fork`
 * 是同一个意思，两种写法等价，从外部拿来的技能不用改写就能直接用。
 */
function resolveMode(raw: Record<string, unknown>): "inline" | "fork" {
  const mode = raw.mode as "inline" | "fork" | undefined;
  if (mode) return mode;
  return raw.context === "fork" ? "fork" : "inline";
}

function parseSkillFile(
  content: string
): { meta: SkillMeta; body: string } | null {
  if (!content.startsWith("---")) return null;

  const endIdx = content.indexOf("---", 3);
  if (endIdx === -1) return null;

  const frontmatter = content.slice(3, endIdx).trim();
  const body = content.slice(endIdx + 3).trim();

  try {
    const raw = yaml.load(frontmatter) as Record<string, unknown> | null;
    if (!raw?.name) return null;

    return {
      meta: {
        name: raw.name as string,
        description: (raw.description as string) ?? "",
        mode: resolveMode(raw),
        model: raw.model as string | undefined,
        forkContext: raw.fork_context as "full" | "recent" | "none" | undefined,
      },
      body,
    };
  } catch {
    return null;
  }
}

/**
 * 生成系统提示词里的 Skill 清单：只列名字和一句话描述，完整 SOP 等模型调
 * LoadSkill 时再取。目录为空时返回空串，调用方据此跳过这一段。
 */
export function buildSkillSection(catalog: SkillCatalog, workDir: string): string {
  const metas = catalog.list();
  if (metas.length === 0) return "";
  const skillsDir = join(workDir, ".alptoudo", "skills");
  const lines = [
    "## Available Skills\n",
    `Skills are installed at: ${skillsDir}`,
    "When creating new skills, always place them under this directory as <skill-name>/SKILL.md.\n",
    "Only Skill names and one-line descriptions are listed below. To activate a Skill on demand call the LoadSkill tool with {name: \"<skill-name>\"}. After activation the Skill's full SOP gets pinned to the environment context, and any tools the Skill declares get registered. Users can also invoke a Skill directly with /<name>.\n",
    "If the user pastes a Skill URL (skills.sh, github.com tree URL, or raw SKILL.md URL) and asks to install / add / get it, call the InstallSkill tool with {url: \"<url>\"} — the new Skill becomes available immediately afterwards.\n",
  ];
  for (const meta of metas) {
    const desc = meta.description.length > 200 ? meta.description.slice(0, 200) + "…" : meta.description;
    lines.push(`- /${meta.name}: ${desc}`);
  }
  return lines.join("\n");
}
