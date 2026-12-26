#!/usr/bin/env bun


import React from "react";
import { render } from "ink";
import { forkEnabled, loadConfig } from "./config/config.js";
import { App } from "./tui/app.js";
import { parseTeammateFlags, runTeammate } from "./teammate.js";
import { parsePrintFlags, runPrintMode } from "./print-mode.js";
import { installSyncOutput } from "./tui/sync-output.js";

// alt-screen 转义码必须在 installSyncOutput 之前送出，否则会被 BSU/ESU 包裹失效。
// 同时记录原始 process.stdout.write，绕过 sync-output 的 patch，确保关闭转义码
// 在 waitUntilExit 后能直接送达终端。
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
// 进入 alt-screen 后必须清屏并把光标归位到左上角：只写 ?1049h 的话，光标会停在
// 切换前的位置（通常是终端底部），后续 TUI 内容就从那里往下画，看起来像贴在屏幕底部。
process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H");
// 配套设全局标记，让 Ink renderer 内部 clearTerminal 跳过在主屏幕上的回放。
(globalThis as { __alptoudo_altscreen?: boolean }).__alptoudo_altscreen = true;

async function main() {
  const args = process.argv.slice(2);

  const teammateArgs = parseTeammateFlags(args);
  if (teammateArgs) {
    try {
      await runTeammate(teammateArgs);
    } catch (err) {
      console.error(`teammate: ${(err as Error).message}`);
      process.exit(1);
    }
    return;
  }

  // -p 模式：非交互式执行，输出结果到 stdout 后退出
  const printArgs = parsePrintFlags(args);
  if (printArgs) {
    try {
      await runPrintMode(printArgs);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
    return;
  }

  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  // --remote 模式：启动 WebSocket 远程控制服务器，替代 TUI
  if (args.includes("--remote")) {
    const { RemoteServer } = await import("./remote/server.js");
    const server = new RemoteServer(
      cfg.providers,
      cfg.mcp_servers,
      cfg.hooks,
      ":18888",
      cfg.enable_coordinator_mode ?? false,
      !forkEnabled(cfg)
    );
    try {
      await server.run();
      // run() 中 server.listen 回调已 resolve，但 HTTP server 持续运行。
      // 用一个永不 resolve 的 Promise 保持进程存活。
      await new Promise(() => {});
    } catch (err) {
      console.error(`Remote server error: ${(err as Error).message}`);
      process.exit(1);
    }
    return;
  }

  // DEC 2026 同步输出：将每帧 stdout 写入包裹在 BSU/ESU 中，消除闪屏
  installSyncOutput();

  const instance = render(
    <App
      providers={cfg.providers}
      mcpServers={cfg.mcp_servers}
      hooks={cfg.hooks}
      sandboxConfig={cfg.sandbox}
      enableCoordinatorMode={cfg.enable_coordinator_mode}
      forkDisabled={!forkEnabled(cfg)}
    />,
    { exitOnCtrlC: false }
  );
  await instance.waitUntilExit();
  // Ink exit() 触发 waitUntilExit 后清理 alt-screen 转义码，让用户的主终端恢复。
  // 用 installSyncOutput 之前的 rawStdoutWrite，绕开 BSU/ESU 包裹让转义码直达终端。
  rawStdoutWrite("\x1b[?1049l");
}

main();
