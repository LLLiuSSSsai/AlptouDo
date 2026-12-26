
import type { Tool, ToolResult } from "../tools/types.js";
import { strArg } from "../tools/types.js";
import type { SkillCatalog } from "./catalog.js";
import type { SkillForkHost, SkillHost } from "./skill.js";
import { runFork, runInline } from "./executor.js";

// On-demand skill activation: returns the full SOP body so it enters the
// conversation as a regular message (progressive disclosure).
export class LoadSkillTool implements Tool {
  name = "LoadSkill";
  description =
    "Activate a skill by name. Returns the full SOP body so you can follow its instructions. Use this when a task matches an available skill's description.";
  category = "read" as const;

  constructor(
    private catalog: SkillCatalog,
    private host: SkillHost,
    // 运行隔离子代理的宿主，mode: fork 的 skill 依赖它；
    // 不传时（宿主未接入子代理运行时）回退成 inline，保证工具始终可用
    private forkHost?: SkillForkHost
  ) {}

  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Name of the skill to activate" },
        },
        required: ["name"],
      },
    };
  }

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const name = strArg(args, "name");
    const skill = this.catalog.get(name);
    if (!skill) {
      const available = this.catalog.list().map((s) => s.name).join(", ") || "(none)";
      return { output: `Skill '${name}' not found. Available skills: ${available}`, isError: true };
    }
    // fork 模式：SOP 正文不进主对话，交给隔离的子代理执行，只把最终结果带回。
    // 这样模型自己加载 skill 和用户敲斜杠命令遵循同一套 mode 语义，声明的隔离
    // 意图在两条路径上都生效。
    if (skill.meta.mode === "fork" && this.forkHost) {
      try {
        return { output: await runFork(skill, "", this.forkHost), isError: false };
      } catch (err) {
        return {
          output: `Skill '${name}' fork execution failed: ${(err as Error).message}`,
          isError: true,
        };
      }
    }

    const body = runInline(skill, "", this.host);
    return { output: `Skill '${name}' activated.\n\n${body}`, isError: false };
  }
}
