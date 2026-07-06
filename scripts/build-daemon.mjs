// 交叉编译 daemon 进 resources/（electron-builder extraResources 携带）。
// 版本注入 package.json 的 version（与 wsl.ts 的部署版本比对一致）。
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

const version = JSON.parse(readFileSync("package.json", "utf8")).version;
mkdirSync("resources/daemon", { recursive: true });
console.log(`[build-daemon] go build v${version} (linux/amd64, CGO off)`);
execFileSync(
  "go",
  [
    "build",
    "-trimpath",
    "-ldflags", `-s -w -X main.version=${version}`,
    "-o", "../resources/daemon/leycode-daemon-linux-x64",
    "./cmd/leycode-daemon",
  ],
  {
    cwd: "daemon",
    stdio: "inherit",
    env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" },
  },
);
console.log("[build-daemon] done → resources/daemon/leycode-daemon-linux-x64");
