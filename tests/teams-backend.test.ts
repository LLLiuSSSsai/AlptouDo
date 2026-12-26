
import { describe, test, expect, afterEach } from "bun:test";
import { detectBackend, detectBackendFromEnv } from "../src/teams/backend.js";

const origTmux = process.env.TMUX;
const origIterm = process.env.ITERM_SESSION_ID;

afterEach(() => {
  if (origTmux === undefined) delete process.env.TMUX;
  else process.env.TMUX = origTmux;
  if (origIterm === undefined) delete process.env.ITERM_SESSION_ID;
  else process.env.ITERM_SESSION_ID = origIterm;
});

describe("detectBackendFromEnv (平台无关)", () => {
  test("inside tmux picks tmux", () => {
    process.env.TMUX = "/tmp/sock,1,0";
    delete process.env.ITERM_SESSION_ID;
    expect(detectBackendFromEnv()).toBe("tmux");
  });
  test("inside iterm2 picks iterm", () => {
    delete process.env.TMUX;
    process.env.ITERM_SESSION_ID = "w0t0p0:ABC";
    expect(detectBackendFromEnv()).toBe("iterm");
  });
  test("tmux wins over iterm", () => {
    process.env.TMUX = "/tmp/sock,1,0";
    process.env.ITERM_SESSION_ID = "w0t0p0:ABC";
    expect(detectBackendFromEnv()).toBe("tmux");
  });
  test("plain terminal falls back to in-process", () => {
    delete process.env.TMUX;
    delete process.env.ITERM_SESSION_ID;
    expect(detectBackendFromEnv()).toBe("in-process");
  });
});

describe("detectBackend Windows 护栏", () => {
  test("在 tmux 会话里，Windows 走 in-process、其它平台走 tmux", () => {
    process.env.TMUX = "/tmp/sock,1,0";
    const got = detectBackend();
    if (process.platform === "win32") {
      expect(got).toBe("in-process");
    } else {
      expect(got).toBe("tmux");
    }
  });
});
