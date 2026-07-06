// 测试用假 daemon：按 stdio 协议应答。模式经 argv[2]：
//   echo（默认）— 应答 {id, ok:true, data:{cmd}}，并在启动时发一个事件
//   crash-after-first — 应答第一个请求后 exit(3)
//   silent-crash — 不应答直接 exit(4)（测连续失败停拉）
import readline from "node:readline";

const mode = process.argv[2] ?? "echo";
if (mode === "silent-crash") process.exit(4);

console.log(JSON.stringify({ event: "state_changed", snapshot: { loggedIn: false } }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => {
  let req;
  try {
    req = JSON.parse(l);
  } catch {
    return;
  }
  console.log(JSON.stringify({ id: req.id, ok: true, data: { cmd: req.cmd, echo: req.echo ?? null } }));
  if (mode === "crash-after-first") process.exit(3);
});
rl.on("close", () => process.exit(0));
