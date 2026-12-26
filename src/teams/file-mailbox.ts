
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  unlinkSync,
  statSync,
  openSync,
  closeSync,
} from "node:fs";
import { join } from "node:path";

export interface FileMailMessage {
  from: string;
  text: string;
  timestamp: string;
  // 已读标记：投递时为 false，被读取或标记后置 true。
  read?: boolean;

  // 结构化消息用的三个字段，普通文本消息留空。
  // type 见 protocol.ts 里的常量；requestId 让应答能对上请求；
  // approve 用可选字段区分「没表态」和「明确拒绝」。
  type?: string;
  requestId?: string;
  approve?: boolean;
}

// ---------------------------------------------------------------------------
// File-based lock.
//
// Uses exclusive-create (wx flag) on a .lock file.  Retries up to maxAttempts
// times with a small random back-off.  Stale locks (older than staleLockMs)
// are automatically removed so a crashed process cannot block others forever.
// ---------------------------------------------------------------------------

// 等待文件锁的总时限。到点抛出异常交给调用方处理，不能悄悄把消息扔掉。
const LOCK_ACQUIRE_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 10_000; // 超过 10 秒的锁视为持有者已崩溃，可以抢占
const LOCK_MIN_BACKOFF_MS = 5;
// 退避上限，避免高并发下越退越久。
const LOCK_MAX_BACKOFF_MS = 80;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireLock(lockFile: string): void {
  // 退避时间指数增长并带抖动，避免多个进程醒在同一时刻反复对撞
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  let backoff = LOCK_MIN_BACKOFF_MS;

  for (;;) {
    try {
      // O_CREAT | O_EXCL | O_WRONLY — fails if the file already exists.
      const fd = openSync(lockFile, "wx");
      closeSync(fd);
      return; // lock acquired
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err; // unexpected filesystem error
      }

      // 锁被别人持有，先看它是不是已经陈旧到可以接管
      try {
        const info = statSync(lockFile);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          try {
            unlinkSync(lockFile);
            continue;
          } catch {
            // another process may have removed it already
          }
        }
      } catch {
        // stat failed — file may have been removed between our open and stat
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `mailbox lock ${lockFile}: 等待超过 ${LOCK_ACQUIRE_TIMEOUT_MS}ms，消息未写入`
        );
      }
      sleepSync(backoff + Math.floor(Math.random() * backoff));
      backoff = Math.min(backoff * 2, LOCK_MAX_BACKOFF_MS);
    }
  }
}

function releaseLock(lockFile: string): void {
  try {
    unlinkSync(lockFile);
  } catch {
    // best-effort — file may already be gone
  }
}

/** Execute `fn` while holding an exclusive .lock file for `filePath`. */
function withLock<T>(filePath: string, fn: () => T): T {
  const lockFile = filePath + ".lock";
  acquireLock(lockFile);
  try {
    return fn();
  } finally {
    releaseLock(lockFile);
  }
}

// ---------------------------------------------------------------------------

export class FileMailbox {
  private filePath: string;

  constructor(dir: string, memberName: string) {
    mkdirSync(dir, { recursive: true });
    // 每个收件人独占一份 JSON 数组文件；已读状态记在每条消息的 read 字段上。
    this.filePath = join(dir, `${memberName}.json`);
  }

  private readAll(): FileMailMessage[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const data = JSON.parse(readFileSync(this.filePath, "utf-8"));
      return Array.isArray(data) ? (data as FileMailMessage[]) : [];
    } catch {
      // 文件损坏时按空信箱处理，不因一条坏数据卡住整个队员
      return [];
    }
  }

  private writeAll(messages: FileMailMessage[]): void {
    writeFileSync(this.filePath, JSON.stringify(messages, null, 2), "utf-8");
  }

  /**
  * 投递一条消息。structured 传入时整条消息原样落盘，
  * 结构化消息的 type / requestId / approve 才能带过去。
  */
  async send(from: string, text: string, structured?: FileMailMessage): Promise<void> {
    const msg: FileMailMessage = structured ?? {
      from,
      text,
      timestamp: new Date().toISOString(),
    };
    msg.read = false;
    withLock(this.filePath, () => {
      const messages = this.readAll();
      messages.push(msg);
      this.writeAll(messages);
    });
  }

  // 读出未读消息并就地标记为已读（读改写整份数组）。
  receiveSync(): FileMailMessage[] {
    return withLock(this.filePath, () => {
      const messages = this.readAll();
      const unread = messages.filter((m) => !m.read);
      if (unread.length > 0) {
        for (const m of messages) m.read = true;
        this.writeAll(messages);
      }
      return unread;
    });
  }

  async receive(): Promise<FileMailMessage[]> {
    return this.receiveSync();
  }

  // 不消费地统计未读条数。
  unreadCount(): number {
    return this.readAll().filter((m) => !m.read).length;
  }

  // 把当前信箱里所有消息标记为已读，不返回内容。
  markAllRead(): void {
    withLock(this.filePath, () => {
      const messages = this.readAll();
      let changed = false;
      for (const m of messages) {
        if (!m.read) {
          m.read = true;
          changed = true;
        }
      }
      if (changed) this.writeAll(messages);
    });
  }

  async *poll(intervalMs = 1000): AsyncGenerator<FileMailMessage> {
    while (true) {
      const messages = await this.receive();
      for (const msg of messages) {
        yield msg;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}
