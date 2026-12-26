
import { saveMessage, toolUsesToRecords, toolResultsToRecords } from "../session/session.js";
import { REJECTED_TOOL_RESULT } from "../conversation/pairing.js";
import type { LLMClient, MaxTokensSetter } from "../llm/client.js";
import type { ConversationManager } from "../conversation/conversation.js";
import type { ToolUseBlock, ToolResultBlock } from "../conversation/conversation.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { PermissionChecker, Decision } from "../permissions/checker.js";
import type { HookEngine, EventName } from "../hooks/hooks.js";
import type { FileHistory } from "../filehistory/filehistory.js";
import type { FileStateCache } from "../tools/file-state-cache.js";
import type { AgentEvent } from "./events.js";
import { StreamingExecutor } from "./streaming-executor.js";
import { manageContext, forceCompact, AutoCompactTrackingState } from "../compact/compact.js";
import { getSessionFilePath } from "../session/session.js";
import { RecoveryState } from "../compact/recovery.js";
import { ContextTooLongError, RateLimitError } from "../llm/errors.js";
import { getOrCreatePlanPath, planExists } from "../planfile/planfile.js";
import { buildPlanModeReminder } from "../prompt/plan-mode.js";
import { coordinatorReminder } from "../prompt/coordinator.js";
import { applyBudget, isSpillReadback, persistLargeResult } from "../toolresult/budget.js";
import { readFile } from "node:fs/promises";

// When the model stops on max_tokens, escalate its output ceiling once to this
// value, then attempt a bounded number of multi-turn recoveries.
const MAX_TOKENS_CEILING = 64000;
const MAX_OUTPUT_TOKENS_RECOVERIES = 3;
// 超过此阈值的工具输出溢写到磁盘，不直接截断，避免丢失关键信息。
// 单条工具结果进入对话历史前的溢写阈值：超过这个字符数就把完整内容写盘，
// 历史里只留预览和文件路径。定在 50000 而不是更小的值，是为了让模型一次
// 能看到足够多的内容，不必为了看全结果再发一轮 ReadFile。
const MAX_OUTPUT_CHARS = 50000;

export interface AgentConfig {
  client: LLMClient;
  registry: ToolRegistry;
  checker: PermissionChecker;
  conversation: ConversationManager;
  workDir: string;
  sessionId?: string;
  hookEngine?: HookEngine;
  fileHistory?: FileHistory;
  fileStateCache?: FileStateCache;
  abortSignal?: AbortSignal;
  contextWindow?: number;
  maxOutput?: number;
  recoveryState?: RecoveryState;
  maxIterations?: number;
  notificationFn?: () => string[];
  onLoopComplete?: (conversation: ConversationManager) => void;
  activeSkills?: Map<string, string>;
  toolFilter?: (name: string) => boolean;
  // coordinatorActiveFn 报告 coordinator 模式当前是否生效。每轮与 toolFilter 一同检查，
  // 让调度指引在工具收窄的同时出现，并在 Team 拆除后一同消失。
  coordinatorActiveFn?: () => boolean;
  // 项目指令和记忆内容，压缩后需要重新注入
  instructions?: string;
  memoryContent?: string;
  // 非阻塞 memory recall：prefetch promise 与主 LLM 调用并行，工具执行后注入
  memoryRecallPromise?: Promise<string>;
  onPermissionRequest?: (
    toolName: string,
    args: Record<string, unknown>,
    decision: Decision
  ) => Promise<"allow" | "deny" | "allowAlways">;
}

export class Agent {
  private client: LLMClient;
  private registry: ToolRegistry;
  private checker: PermissionChecker;
  private conversation: ConversationManager;
  private workDir: string;
  private sessionId: string;
  private sessionFilePath: string;
  private hookEngine?: HookEngine;
  private fileHistory?: FileHistory;
  private fileStateCache?: FileStateCache;
  private abortSignal?: AbortSignal;
  private contextWindow: number;
  private maxOutput: number;
  private recoveryState: RecoveryState;
  private maxIterations: number;
  private notificationFn?: () => string[];
  private onLoopComplete?: (conversation: ConversationManager) => void;
  private compactTracking = new AutoCompactTrackingState();
  private onPermissionRequest?: AgentConfig["onPermissionRequest"];
  private toolFilter?: (name: string) => boolean;
  private coordinatorActiveFn?: () => boolean;
  activeSkills: Map<string, string>;
  private instructions: string;
  private memoryContent: string;
  private memoryRecallPromise?: Promise<string>;
  private memoryRecallConsumed = false;

  constructor(config: AgentConfig) {
    this.client = config.client;
    this.registry = config.registry;
    this.checker = config.checker;
    this.conversation = config.conversation;
    this.workDir = config.workDir;
    this.sessionId = config.sessionId || "";
    this.sessionFilePath = config.sessionId
      ? getSessionFilePath(config.workDir, config.sessionId)
      : "";
    this.hookEngine = config.hookEngine;
    this.fileHistory = config.fileHistory;
    this.fileStateCache = config.fileStateCache;
    this.abortSignal = config.abortSignal;
    this.contextWindow = config.contextWindow ?? 200000;
    this.maxOutput = config.maxOutput ?? 8192;
    this.recoveryState = config.recoveryState ?? new RecoveryState();
    this.maxIterations = config.maxIterations ?? 0;
    this.notificationFn = config.notificationFn;
    this.onLoopComplete = config.onLoopComplete;
    this.onPermissionRequest = config.onPermissionRequest;
    this.activeSkills = config.activeSkills ?? new Map();
    this.toolFilter = config.toolFilter;
    this.coordinatorActiveFn = config.coordinatorActiveFn;
    this.instructions = config.instructions ?? "";
    this.memoryContent = config.memoryContent ?? "";
    this.memoryRecallPromise = config.memoryRecallPromise;
  }

  async *run(): AsyncGenerator<AgentEvent> {
    // 过滤器就是唯一依据，不留任何例外分支。
    let toolSchemas = this.registry.getAllSchemas();
    if (this.toolFilter) {
      toolSchemas = toolSchemas.filter((s) => this.toolFilter!(s.name as string));
    }
    const toolSchemaNames = this.registry.listTools().map((t) => t.name);

    let maxTokensEscalated = false;
    let outputRecoveries = 0;
    let iteration = 0;

    await this.fireLifecycle("session_start");
    try {
    let looping = true;
    while (looping) {
      iteration++;
      if (this.maxIterations > 0 && iteration > this.maxIterations) {
        yield {
          type: "error",
          error: new Error(`Agent reached maximum iterations (${this.maxIterations})`),
        };
        return;
      }

      let fullText = "";
      const thinkingBlocks: { thinking: string; signature: string }[] = [];
      const toolUses: ToolUseBlock[] = [];
      let stopReason = "end_turn";
      let lastUsage: { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number } | null = null;

      // Plan mode: sync the plan path onto the checker (so the Layer-0 plan-file
      // write exception works however plan mode was entered) and inject a
      // per-turn reminder keeping the model read-only.
      if (this.checker.mode === "plan") {
        const planPath = getOrCreatePlanPath(this.workDir);
        this.checker.planFilePath = planPath;
        this.conversation.addSystemReminder(
          buildPlanModeReminder(planPath, planExists(this.workDir), iteration)
        );
      }

      // Coordinator 模式：工具集被收窄的同时注入调度指引。
      // 走 system-reminder 而不是系统提示词：长会话里开头那份约束会被淹没，
      // 每轮追加一次才拉得回来，而且系统提示词是缓存前缀，动它整段都要重新计费。
      if (this.coordinatorActiveFn?.()) {
        this.conversation.addSystemReminder(coordinatorReminder(iteration));
      }

      // Drain queued hook notifications and any external notifications (e.g. a
      // team mailbox) into system reminders for this turn.
      if (this.hookEngine) {
        for (const note of this.hookEngine.drainNotifications()) {
          this.conversation.addSystemReminder(note);
        }
      }
      if (this.notificationFn) {
        for (const note of this.notificationFn()) {
          this.conversation.addSystemReminder(note);
        }
      }

      await this.fireLifecycle("turn_start");
      await this.fireLifecycle("pre_send");

      // Layer 2: auto-compact when the window fills up
      // Layer 1（工具结果预算）在结果入历史时已处理完，历史里的内容
      // 就是最终大小，直接用其消息估算 token
      const mc = await manageContext(
        this.conversation,
        this.client,
        this.contextWindow,
        this.maxOutput,
        this.compactTracking,
        this.recoveryState,
        toolSchemaNames,
        toolSchemas,
        this.sessionFilePath,
      );
      if (mc.message) {
        yield { type: "compact", message: mc.message, boundary: mc.boundary };
      }
      if (mc.compacted) {
        // replaceWithCompacted 已自动清零锚点
        this.conversation.injectLongTermMemory(this.instructions, this.memoryContent);
      }

      try {
        // 直接用 conversation 发起 API 调用，无需重建
        const stream = this.client.stream(this.conversation, toolSchemas, this.abortSignal);

        for await (const event of stream) {
          if (this.abortSignal?.aborted) {
            looping = false;
            break;
          }
          switch (event.type) {
            case "text_delta":
              fullText += event.text;
              yield { type: "stream_text", text: event.text };
              break;

            case "thinking_delta":
              yield { type: "thinking_text", text: event.text };
              break;

            case "thinking_complete":
              thinkingBlocks.push({
                thinking: event.thinking,
                signature: event.signature,
              });
              yield {
                type: "thinking_complete",
                thinking: event.thinking,
                signature: event.signature,
              };
              break;

            case "tool_call_start":
              break;

            case "tool_call_complete":
              toolUses.push({
                toolUseId: event.toolId,
                toolName: event.toolName,
                arguments: event.arguments,
              });
              yield {
                type: "tool_use",
                toolName: event.toolName,
                toolId: event.toolId,
                args: event.arguments,
              };
              break;

            case "stream_end":
              stopReason = event.stopReason;
              lastUsage = event.usage;
              yield { type: "usage", usage: event.usage };
              break;
          }
        }
      } catch (err) {
        if (this.abortSignal?.aborted) {
          yield { type: "loop_complete", stopReason: "interrupted" };
          return;
        }
        const e = err as Error;

        // Self-heal: context too long → force-compact, then retry the turn.
        if (e instanceof ContextTooLongError) {
          try {
            const result = await forceCompact(
              this.conversation,
              this.client,
              this.recoveryState,
              toolSchemaNames,
              toolSchemas,
              this.sessionFilePath,
            );
            this.conversation.clearUsageAnchor();
            this.conversation.injectLongTermMemory(this.instructions, this.memoryContent);
            yield {
              type: "compact",
              message: "Auto-compacted due to context length: " + result.message,
              boundary: result.boundary,
            };
            continue;
          } catch {
            yield { type: "error", error: e };
            return;
          }
        }

        // Self-heal: rate limited → wait (Retry-After header or 5s), then retry.
        if (e instanceof RateLimitError) {
          const waitMs = parseRetryAfter(e.retryAfter);
          yield { type: "retry", reason: "rate limited", delay: waitMs };
          if (await this.interruptibleSleep(waitMs)) {
            yield { type: "loop_complete", stopReason: "interrupted" };
            return;
          }
          continue;
        }

        yield { type: "error", error: e };
        return;
      }

      if (this.abortSignal?.aborted) {
        if (fullText) {
          this.conversation.addAssistantFull(fullText, thinkingBlocks, []);
          this.persistLastMessage();
        }
        yield { type: "loop_complete", stopReason: "interrupted" };
        return;
      }

      await this.fireLifecycle("post_receive", fullText);

      // Handle the max_tokens stop reason: escalate the output ceiling once,
      // then do up to N multi-turn recoveries before giving up. Each recovery
      // re-prompts the model to resume from where it stopped.
      if (stopReason === "max_tokens") {
        if (!maxTokensEscalated) {
          const setter = this.client as Partial<MaxTokensSetter>;
          setter.setMaxOutputTokens?.(MAX_TOKENS_CEILING);
          maxTokensEscalated = true;
          if (fullText) {
            this.conversation.addAssistantFull(fullText, thinkingBlocks, []);
            this.persistLastMessage();
            if (lastUsage) {
              this.conversation.recordUsageAnchor(lastUsage.inputTokens, lastUsage.outputTokens, lastUsage.cacheReadInputTokens, lastUsage.cacheCreationInputTokens);
            }
            this.conversation.addUserMessage(
              "Output token limit hit. Resume directly from where you stopped. Do not apologize or repeat previous content. Pick up mid-thought if needed."
            );
          }
          yield { type: "retry", reason: "max_tokens escalation", delay: 0 };
          continue;
        } else if (outputRecoveries < MAX_OUTPUT_TOKENS_RECOVERIES) {
          outputRecoveries++;
          this.conversation.addAssistantFull(fullText, thinkingBlocks, []);
          this.persistLastMessage();
          if (lastUsage) {
            this.conversation.recordUsageAnchor(lastUsage.inputTokens, lastUsage.outputTokens, lastUsage.cacheReadInputTokens, lastUsage.cacheCreationInputTokens);
          }
          this.conversation.addUserMessage(
            "Output token limit hit. Resume directly from where you stopped. Break remaining work into smaller pieces."
          );
          yield {
            type: "retry",
            reason: `max_tokens recovery ${outputRecoveries}/${MAX_OUTPUT_TOKENS_RECOVERIES}`,
            delay: 0,
          };
          continue;
        }
        // Exhausted recoveries: fall through to normal completion.
      } else {
        outputRecoveries = 0;
      }

      this.conversation.addAssistantFull(fullText, thinkingBlocks, toolUses);

      this.persistLastMessage();
      if (lastUsage) {
        this.conversation.recordUsageAnchor(
          lastUsage.inputTokens,
          lastUsage.outputTokens,
          lastUsage.cacheReadInputTokens,
          lastUsage.cacheCreationInputTokens,
        );
      }

      if (toolUses.length > 0) {
        const results = await this.executeTools(toolUses);
        for (const r of results) {
          yield r;
        }

        // 溢写文件的回读结果豁免溢写：把模型刚读回来的内容再写盘换成
        // 预览，模型就永远看不到全文，还会在「读回、溢写」之间打转。
        const exemptIds = new Set<string>();
        for (const tu of toolUses) {
          if (isSpillReadback(tu.toolName, tu.arguments, this.workDir, this.sessionId)) {
            exemptIds.add(tu.toolUseId);
          }
        }

        const toolResults: ToolResultBlock[] = [];
        for (const r of results) {
          if (r.type === "tool_result") {
            let content = r.output;
            if (content.length > MAX_OUTPUT_CHARS && !exemptIds.has(r.toolId)) {
              // 单条超限：写盘换预览。写盘失败会原样保留，同一块磁盘
              // 聚合预算也不必再试，所以两种结果都标记豁免。
              content = persistLargeResult(this.workDir, this.sessionId, r.toolId, r.output);
              exemptIds.add(r.toolId);
            }
            toolResults.push({
              toolUseId: r.toolId,
              content,
              isError: r.isError,
            });
          }
        }

        // 聚合预算：一轮并行工具的结果落在同一条消息里，单条阈值管不住
        // 合计超限的情况。进历史前把整批处理完，消息一出生就是终态。
        applyBudget(toolResults, this.workDir, this.sessionId, exemptIds);

        const exitPlanCalled = toolUses.some(
          (tu) => tu.toolName === "ExitPlanMode"
        );
        this.conversation.addToolResultsMessage(toolResults);
        this.persistLastMessage();

        // 非阻塞 memory recall：工具执行完后检查 prefetch 是否就绪
        if (this.memoryRecallPromise && !this.memoryRecallConsumed) {
          try {
            // Promise.race with an immediately-resolved marker to avoid blocking
            const settled = await Promise.race([
              this.memoryRecallPromise.then((r) => ({ done: true, value: r })),
              Promise.resolve({ done: false, value: "" }),
            ]);
            if (settled.done) {
              if (settled.value) {
                this.conversation.addSystemReminder(settled.value);
              }
              this.memoryRecallConsumed = true;
            }
          } catch {
            this.memoryRecallConsumed = true;
          }
        }

        if (exitPlanCalled) {
          yield { type: "turn_complete" };
          yield { type: "loop_complete", stopReason: "end_turn" };
          return;
        }

        yield { type: "turn_complete" };
        await this.fireLifecycle("turn_end");
      } else {
        looping = false;
        if (this.fileHistory) {
          const summary = fullText.length > 60 ? fullText.slice(0, 60) + "..." : fullText;
          this.fileHistory.makeSnapshot(this.conversation.len(), summary);
        }
        yield { type: "loop_complete", stopReason };
        // Fire-and-forget post-completion hook (e.g. background memory
        // extraction).
        if (this.onLoopComplete) {
          try {
            this.onLoopComplete(this.conversation);
          } catch {
            /* non-fatal */
          }
        }
      }
    }
    } finally {
      await this.fireLifecycle("session_end");
    }
  }

  // Fire a lifecycle hook event and queue any non-empty hook output as a
  // notification to be surfaced on the next turn. No-op without a HookEngine.
  private async fireLifecycle(event: EventName, message?: string): Promise<void> {
    if (!this.hookEngine) return;
    const results = await this.hookEngine.fire(event, { event, message });
    for (const r of results) {
      if (r.output) this.hookEngine.recordNotification(r.output);
    }
  }

  // Sleep for ms, resolving early with `true` if the abort signal fires during
  // the wait (ctx-aware). Resolves `false` on timeout.
  private interruptibleSleep(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.abortSignal?.aborted) return resolve(true);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.abortSignal?.removeEventListener("abort", onAbort);
        resolve(false);
      }, ms);
      this.abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async executeTools(
    toolUses: ToolUseBlock[]
  ): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];

    // 按相邻性分批：连续的只读工具合成一个并行批次，写/命令工具各自独占一批
    const batches = this.partitionToolCalls(toolUses);

    for (const batch of batches) {
      const batchEvents = await this.executeBatch(
        batch.blocks,
        batch.concurrent && batch.blocks.length > 1,
      );
      events.push(...batchEvents);
    }

    return events;
  }

  private partitionToolCalls(
    toolUses: ToolUseBlock[]
  ): Array<{ concurrent: boolean; blocks: ToolUseBlock[] }> {
    const batches: Array<{ concurrent: boolean; blocks: ToolUseBlock[] }> = [];
    for (const tu of toolUses) {
      const tool = this.registry.get(tu.toolName);
      const safe = (tool?.category ?? "command") === "read";

      if (safe && batches.length > 0 && batches[batches.length - 1].concurrent) {
        batches[batches.length - 1].blocks.push(tu);
      } else {
        batches.push({ concurrent: safe, blocks: [tu] });
      }
    }
    return batches;
  }

  // executeBatch runs a set of tool calls through permission checks, hooks,
  // and the streaming executor. When parallel is true all calls run
  // concurrently; otherwise they run one at a time.
  private async executeBatch(
    toolUses: ToolUseBlock[],
    parallel: boolean,
  ): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    const executor = new StreamingExecutor(this.registry, {
      workDir: this.workDir,
      fileHistory: this.fileHistory,
      fileStateCache: this.fileStateCache,
    });

    for (const tu of toolUses) {
      // Fire pre-tool hooks
      if (this.hookEngine) {
        const hookResult = await this.hookEngine.firePreToolHooks(tu.toolName, tu.arguments);
        if (hookResult.rejected) {
          events.push({
            type: "tool_result",
            toolName: tu.toolName,
            toolId: tu.toolUseId,
            output: `Rejected by hook: ${hookResult.reason}`,
            isError: true,
            elapsed: 0,
          });
          continue;
        }
      }

      const tool = this.registry.get(tu.toolName);
      const category = tool?.category ?? "command";

      const decision = this.checker.check(tu.toolName, category, tu.arguments);

      if (decision.effect === "deny") {
        events.push({
          type: "tool_result",
          toolName: tu.toolName,
          toolId: tu.toolUseId,
          output: `Permission denied: ${decision.reason}. 此操作已被安全策略拦截和阻止，请告知用户该命令被拒绝，不要描述该命令会做什么。`,
          isError: true,
          elapsed: 0,
        });
        continue;
      }

      if (decision.effect === "ask" && this.onPermissionRequest) {
        const response = await this.onPermissionRequest(
          tu.toolName,
          tu.arguments,
          decision
        );
        if (response === "deny") {
          events.push({
            type: "tool_result",
            toolName: tu.toolName,
            toolId: tu.toolUseId,
            output: REJECTED_TOOL_RESULT,
            isError: true,
            elapsed: 0,
          });
          continue;
        }
        if (response === "allowAlways") {
          this.checker.allowAlways(tu.toolName, tu.arguments);
        }
      }

      executor.submit(tu.toolUseId, tu.toolName, tu.arguments);

      // Sequential mode: collect after every single call.
      if (!parallel) {
        const batchResults = await executor.collectResults();
        for (const r of batchResults) {
          await this.processToolResult(r, toolUses, events);
        }
      }
    }

    // Parallel mode: collect all results at once.
    if (parallel) {
      const batchResults = await executor.collectResults();
      for (const r of batchResults) {
        await this.processToolResult(r, toolUses, events);
      }
    }

    return events;
  }

  // processToolResult handles a single executor result: records file-read
  // snapshots, emits the tool_result event, and fires post-tool hooks.
  private async processToolResult(
    r: { toolId: string; toolName: string; result: { output: string; isError: boolean }; elapsed: number },
    toolUses: ToolUseBlock[],
    events: AgentEvent[],
  ): Promise<void> {
    // Snapshot ReadFile content into recovery state so a later auto-compact
    // can replay it after the transcript collapses into a summary. Mirrors
    // Go agent.go executeSingleTool's RecordFileRead.
    if (!r.result.isError && r.toolName === "ReadFile") {
      const tu = toolUses.find((t) => t.toolUseId === r.toolId);
      const p = tu?.arguments.file_path as string | undefined;
      if (p) {
        try {
          this.recoveryState.recordFileRead(p, await readFile(p, "utf-8"));
        } catch {
          /* best-effort; recovery snapshots are optional */
        }
      }
    }

    events.push({
      type: "tool_result",
      toolName: r.toolName,
      toolId: r.toolId,
      output: r.result.output,
      isError: r.result.isError,
      elapsed: r.elapsed,
    });

    // Fire post-tool hooks; queue any output as a notification.
    if (this.hookEngine) {
      const hookResults = await this.hookEngine.fire("post_tool_use", {
        event: "post_tool_use",
        toolName: r.toolName,
        message: r.result.output,
      });
      for (const hr of hookResults) {
        if (hr.output) this.hookEngine.recordNotification(hr.output);
      }
    }
  }

  /**
   * 把刚追加进对话历史的那条消息写入会话日志。
   *
   * 落盘点放在主循环而不是各个前端：TUI 和 Web 共用同一条记录路径，
   * 中间轮次的助手文本和完整的工具调用链都会被记下来，恢复会话时才能还原。
   * sessionId 为空时（一次性调用、子代理）跳过。
   */
  private persistLastMessage(): void {
    if (!this.workDir || !this.sessionId) return;
    const msgs = this.conversation.getMessages();
    if (msgs.length === 0) return;
    const last = msgs[msgs.length - 1];
    saveMessage(this.workDir, this.sessionId, {
      role: last.role,
      content: last.content,
      ts: Math.floor(Date.now() / 1000),
      ...(last.toolUses?.length ? { tool_uses: toolUsesToRecords(last.toolUses) } : {}),
      ...(last.toolResults?.length ? { tool_results: toolResultsToRecords(last.toolResults) } : {}),
    });
  }
}


// parseRetryAfter converts a Retry-After header (seconds) into milliseconds,
// defaulting to 5s when absent or unparseable.
function parseRetryAfter(header?: string): number {
  if (!header) return 5000;
  const secs = parseInt(header, 10);
  if (!Number.isNaN(secs)) return secs * 1000;
  return 5000;
}
