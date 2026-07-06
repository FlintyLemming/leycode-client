/**
 * main 进程文件日志（JSON lines、按日、保留 14 天）。
 * 排障约束：无 Windows 测试环境，日志是唯一现场——宁多勿少；
 * token/secret 类字段值一律脱敏。
 */
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const KEEP_DAYS = 14;
const REDACT_KEY = /token|secret|password/i;

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(scope: string): Logger;
  close(): void;
}

export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = REDACT_KEY.test(k) ? "«redacted»" : v;
  }
  return out;
}

function prune(dir: string): void {
  const cutoff = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
  for (const f of readdirSync(dir)) {
    const m = /^main-(\d{4})-(\d{2})-(\d{2})\.log$/.exec(f);
    if (!m) continue;
    if (new Date(`${m[1]}-${m[2]}-${m[3]}`).getTime() < cutoff) {
      try {
        unlinkSync(join(dir, f));
      } catch {
        /* 清理失败不致命 */
      }
    }
  }
}

export function createLogger(dir: string, opts: { mirrorConsole?: boolean } = {}): Logger {
  mkdirSync(dir, { recursive: true });
  prune(dir);
  const file = join(dir, `main-${new Date().toISOString().slice(0, 10)}.log`);

  const write = (level: string, scope: string, msg: string, fields?: Record<string, unknown>) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      ...(scope ? { scope } : {}),
      msg,
      ...(fields ? redactFields(fields) : {}),
    });
    try {
      appendFileSync(file, line + "\n");
    } catch {
      /* 磁盘异常时不拖垮主流程 */
    }
    if (opts.mirrorConsole) {
      // eslint-disable-next-line no-console
      console.log(line);
    }
  };

  const make = (scope: string): Logger => ({
    debug: (m, f) => write("debug", scope, m, f),
    info: (m, f) => write("info", scope, m, f),
    warn: (m, f) => write("warn", scope, m, f),
    error: (m, f) => write("error", scope, m, f),
    child: (s) => make(scope ? `${scope}.${s}` : s),
    close: () => {},
  });
  return make("");
}
