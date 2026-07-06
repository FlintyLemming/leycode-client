// Leycode stdio 行为探针 —— 验证 Electron main 侧 spawn("wsl.exe", ["--exec", ...]) 的关键假设。
// Windows 上运行（需 Node ≥ 18）：node scripts/win-probe-stdio.mjs
// 把终端完整输出发回开发者。
import { spawn } from "node:child_process";

const out = (name, value) => console.log(`[probe] ${name} = ${JSON.stringify(value)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) JSON-lines 回环：UTF-8 中文按字节原样、行不被改写（\n 不变 \r\n）
{
  const cat = spawn("wsl.exe", ["--exec", "cat"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let buf = Buffer.alloc(0);
  cat.stdout.on("data", (d) => (buf = Buffer.concat([buf, d])));
  const line = JSON.stringify({ id: 1, cmd: "status", note: "中文✓" }) + "\n";
  cat.stdin.write(line, "utf8");
  await sleep(1500);
  out("roundtrip-equal", buf.toString("utf8") === line);
  out("roundtrip-hex-tail", buf.subarray(-4).toString("hex")); // 期望 …0a（无 0d）
  // 2) stdin EOF → 子进程退出（托盘退出即停的机制）
  cat.stdin.end();
  const code = await Promise.race([new Promise((r) => cat.on("exit", r)), sleep(5000).then(() => "TIMEOUT")]);
  out("exit-after-eof", code);
}

// 3) 大行（2MB）不截断（快照可能较大）
{
  const cat = spawn("wsl.exe", ["--exec", "cat"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let n = 0;
  cat.stdout.on("data", (d) => (n += d.length));
  const big = "x".repeat(2 * 1024 * 1024) + "\n";
  cat.stdin.write(big);
  cat.stdin.end();
  await new Promise((r) => cat.on("exit", r));
  out("bigline-bytes", { sent: big.length, received: n });
}

// 4) kill wsl.exe 包装进程是否连带终止 WSL 内进程（3 秒兜底 pkill 是否必要）
{
  const marker = `leyprobe-${Date.now()}`;
  const sleeper = spawn("wsl.exe", ["--exec", "sh", "-c", `exec sleep 300 #${marker}`], { stdio: "ignore", windowsHide: true });
  await sleep(1500);
  sleeper.kill();
  await sleep(1500);
  const check = spawn("wsl.exe", ["--exec", "sh", "-c", `pgrep -f ${marker} || echo GONE`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let res = "";
  check.stdout.on("data", (d) => (res += d.toString()));
  await new Promise((r) => check.on("exit", r));
  out("wsl-process-after-kill", res.trim()); // GONE = kill 会传导；数字 = 需要 pkill 兜底
  spawn("wsl.exe", ["--exec", "sh", "-c", `pkill -f ${marker} || true`], { stdio: "ignore", windowsHide: true });
}

console.log("\n[probe] 全部完成——把以上输出整段发回。");
