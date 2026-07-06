/**
 * daemon 子进程管理 + stdio JSON-lines 客户端（设计 §4.2 / §8.2）。
 * 生产：command="wsl.exe"、args=["--exec", <abs>/leycode-daemon, "--stdio"]。
 * stdout 每行一个 JSON：{id,ok,data|error} 响应 | {event,...} 事件。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { DaemonProcStatus } from "@shared/contract";
import type { Logger } from "./log";

export interface DaemonClientOptions {
  command: string;
  args: string[];
  log: Logger;
  onEvent(name: string, payload: Record<string, unknown>): void;
  onStatus(s: DaemonProcStatus): void;
  /** 每次拉起前执行：清理孤儿实例（探针实测 kill wsl.exe 不传导，须 pkill） */
  beforeSpawn?: () => Promise<void>;
  forceKill?: () => Promise<void>;
  restartBaseMs?: number;
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
  cmd: string;
}

const MAX_SILENT_FAILURES = 5;

export class DaemonClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private stopped = false;
  private failures = 0;
  private restarting = false;
  private gotValidLine = false;
  private daemonVersion = "";
  private spawning: Promise<void> | null = null;
  private log: Logger;

  constructor(private opts: DaemonClientOptions) {
    this.log = opts.log.child("daemon");
  }

  status(): DaemonProcStatus {
    return {
      running: this.child !== null && !this.restarting,
      restarting: this.restarting,
      failures: this.failures,
      daemonVersion: this.daemonVersion,
    };
  }

  private pushStatus(): void {
    this.opts.onStatus(this.status());
  }

  start(): void {
    this.stopped = false;
    this.spawning = this.spawnChild();
  }

  private async spawnChild(): Promise<void> {
    this.gotValidLine = false;
    this.restarting = false;
    try {
      await this.opts.beforeSpawn?.();
    } catch (err) {
      this.log.warn("beforeSpawn 清理失败（继续拉起）", { err: String(err) });
    }
    if (this.stopped) return;
    this.log.info("拉起 daemon", { command: this.opts.command, args: this.opts.args });
    const child = spawn(this.opts.command, this.opts.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;

    createInterface({ input: child.stdout }).on("line", (line) => this.handleLine(line));
    createInterface({ input: child.stderr }).on("line", (line) => this.log.child("stderr").info(line));

    child.on("error", (err) => this.log.error("daemon 进程错误", { err: String(err) }));
    child.on("exit", (code, signal) => {
      this.log.warn("daemon 退出", { code, signal, stopped: this.stopped, gotValidLine: this.gotValidLine });
      this.child = null;
      const err = new Error("daemon 已退出");
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      if (this.stopped) return;
      this.failures = this.gotValidLine ? 0 : this.failures + 1;
      if (this.failures >= MAX_SILENT_FAILURES) {
        this.log.error("daemon 连续拉起失败，停止重试", { failures: this.failures });
        this.pushStatus();
        return;
      }
      this.restarting = true;
      this.pushStatus();
      const base = this.opts.restartBaseMs ?? 1000;
      const delay = Math.min(base * 2 ** Math.max(this.failures, 0), 60000);
      setTimeout(() => {
        if (!this.stopped) void this.spawnChild();
      }, delay);
    });
    this.pushStatus();
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.log.warn("非法协议行", { line: line.slice(0, 200) });
      return;
    }
    if (!this.gotValidLine) {
      this.gotValidLine = true;
      this.failures = 0;
      this.pushStatus();
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) {
        this.log.debug("命令成功", { cmd: p.cmd });
        p.resolve(msg.data);
      } else {
        const e = (msg.error ?? {}) as { code?: string; message?: string };
        this.log.warn("命令失败", { cmd: p.cmd, code: e.code, message: e.message });
        p.reject(new Error(e.message ?? "daemon 返回未知错误"));
      }
      return;
    }
    if (typeof msg.event === "string") {
      const { event, ...payload } = msg;
      if (event === "state_changed") {
        const snap = payload.snapshot as { daemonVersion?: string } | undefined;
        if (snap?.daemonVersion) this.daemonVersion = snap.daemonVersion;
      }
      this.opts.onEvent(event as string, payload);
    }
  }

  async request<T>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 60000): Promise<T> {
    if (!this.child && this.spawning) {
      await this.spawning; // start() 刚触发、首个 spawn 尚未完成时等它就位
    }
    const child = this.child;
    if (!child || this.stopped) {
      return Promise.reject(new Error("daemon 未运行"));
    }
    const id = this.nextId++;
    this.log.debug("发送命令", { id, cmd });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`daemon 命令超时: ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, cmd });
      child.stdin.write(JSON.stringify({ id, cmd, ...args }) + "\n", (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    if (!child) return;
    this.log.info("停止 daemon（关 stdin → EOF）");
    child.stdin.end();
    const exited = await Promise.race([
      new Promise<boolean>((r) => child.once("exit", () => r(true))),
      new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
    ]);
    if (!exited) {
      this.log.warn("daemon 3 秒未退出，执行兜底 kill");
      try {
        await this.opts.forceKill?.();
      } catch (err) {
        this.log.error("forceKill 失败", { err: String(err) });
      }
      child.kill();
    }
    this.child = null;
  }
}
