
import type { Tool, ToolCategory, ToolContext, ToolResult } from "./types.js";

/**
 * 让 Agent 以结构化数据交付最终结果。
 * 非交互模式和 coordinator 模式下，调用方要的是能直接解析的 JSON，
 * 而不是夹在自然语言里的一段文字。
 */
export class SyntheticOutputTool implements Tool {
  name = "SyntheticOutput";
  description =
    "Return structured output in JSON format. Use this tool to return your final response " +
    "as structured data in non-interactive or coordinator mode sessions.";
  category: ToolCategory = "read";

  /** jsonSchema 可选，设置后校验 output 是否符合调用方约定的结构。 */
  constructor(private jsonSchema?: Record<string, unknown>) {}

  schema(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: {
        type: "object",
        properties: {
          output: {
            description:
              "The structured result: an object, an array, or a plain string",
          },
        },
        required: ["output"],
      },
    };
  }

  async execute(
    args: Record<string, unknown>,
    _ctx: ToolContext
  ): Promise<ToolResult> {
    if (!("output" in args)) {
      return { output: "Error: output is required", isError: true };
    }
    const output = args.output;

    const err = this.validateSchema(output);
    if (err) {
      return {
        output: `Output does not match required schema: ${err}`,
        isError: true,
      };
    }

    // 字符串原样返回，不做二次 JSON 包装
    if (typeof output === "string") {
      return { output, isError: false };
    }

    try {
      return { output: JSON.stringify(output, null, 2), isError: false };
    } catch (e) {
      return {
        output: `Error: output is not serializable: ${(e as Error).message}`,
        isError: true,
      };
    }
  }

  /**
   * 只覆盖顶层类型和必填字段，返回空字符串表示通过。
   * 完整的 JSON Schema 校验没有必要，这里挡的是模型交付结构明显走样的情况。
   */
  private validateSchema(data: unknown): string {
    if (!this.jsonSchema) return "";

    const expected = this.jsonSchema.type;
    if (typeof expected === "string") {
      const isArray = Array.isArray(data);
      const isObject = typeof data === "object" && data !== null && !isArray;
      if (expected === "object" && !isObject) {
        return `Expected object, got ${isArray ? "array" : typeof data}`;
      }
      if (expected === "array" && !isArray) {
        return `Expected array, got ${typeof data}`;
      }
      if (expected === "string" && typeof data !== "string") {
        return `Expected string, got ${isArray ? "array" : typeof data}`;
      }
    }

    const required = this.jsonSchema.required;
    if (
      Array.isArray(required) &&
      typeof data === "object" &&
      data !== null &&
      !Array.isArray(data)
    ) {
      const obj = data as Record<string, unknown>;
      const missing = required.filter(
        (k): k is string => typeof k === "string" && !(k in obj)
      );
      if (missing.length > 0) {
        return `Missing required fields: ${missing.join(", ")}`;
      }
    }

    return "";
  }
}
