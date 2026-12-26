# Agent 主运行流程

展示 `Agent.run()` 的核心控制流：每轮调用模型、处理流式事件、执行工具并将结果回灌；同时涵盖上下文压缩、重试及退出路径。

```mermaid
flowchart TD
    start([Agent.run 开始]) --> init[筛选工具并初始化迭代状态]
    init --> sessionStart[触发 session_start]
    sessionStart --> turn[新一轮迭代]
    turn --> limit{超过 maxIterations?}
    limit -->|是| maxError[发出 error 并结束]
    limit -->|否| reminders[注入 Plan / Coordinator / 通知提醒]
    reminders --> turnHooks[触发 turn_start 与 pre_send]
    turnHooks --> compact[manageContext 检查并压缩上下文]
    compact --> send[调用 LLMClient.stream]
    send --> stream{接收模型事件}
    stream -->|文本 / 思考| emit[向调用方流式发出事件]
    emit --> stream
    stream -->|工具调用| recordTool[记录工具请求并发出 tool_use]
    recordTool --> stream
    stream -->|stream_end| stopCheck{停止原因}
    stopCheck -->|ContextTooLong| forceCompact[强制压缩并重试]
    forceCompact --> turn
    stopCheck -->|RateLimit| wait[等待 Retry-After 或默认 5 秒]
    wait --> turn
    stopCheck -->|其他错误| error[发出 error 并结束]
    stopCheck -->|max_tokens| recover[提升输出上限或续写恢复]
    recover --> turn
    stopCheck -->|正常结束| assistant[写入助手消息并保存会话]
    assistant --> hasTools{有工具调用?}
    hasTools -->|是| partition[按顺序将只读工具合并并行批次]
    partition --> execute[权限检查、工具钩子、StreamingExecutor 执行]
    execute --> budget[处理工具结果预算与大结果溢写]
    budget --> addResults[工具结果写入对话并保存会话]
    addResults --> planExit{调用 ExitPlanMode?}
    planExit -->|是| done[发出 turn_complete 与 loop_complete]
    planExit -->|否| turnEnd[发出 turn_complete 并触发 turn_end]
    turnEnd --> turn
    hasTools -->|否| snapshot[可选：创建文件历史快照]
    snapshot --> complete[发出 loop_complete 并调用完成回调]
    maxError --> finally[finally: 触发 session_end]
    error --> finally
    done --> finally
    complete --> finally
```
