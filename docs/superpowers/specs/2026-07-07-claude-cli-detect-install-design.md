# Leycode Client · Claude CLI 检测与安装设计

| | |
|---|---|
| **文档类型** | 客户端功能设计（Windows 壳侧，daemon 零改动） |
| **日期** | 2026-07-07 |
| **状态** | 已评审待实施 |
| **关联** | 本仓库 `2026-07-04-leycode-client-design.md`（启动序列 §4.1、设置页、首页卡片）；`src/main/wsl.ts`（runWsl / 孤儿清理模式） |

> Claude Code 运行在 WSL 内，但客户端此前不关心 claude 二进制是否存在。本设计新增：启动时检测 WSL 内 Claude CLI 安装状态与版本；未安装时非阻断提示，经用户确认后在应用内执行官方安装脚本并流式展示日志；设置页「关于」卡追加状态/版本行。

---

## 一、拍板汇总（已与用户确认）

| 决策点 | 拍板 |
|---|---|
| 阻断策略 | **非阻断**。未安装不挡登录/同步流程，仅首页提示卡 + 设置页状态行。Leycode 配置同步本身不依赖 claude 二进制 |
| 实现落点 | **main 进程**（方案 A）。与 WSL 探测/daemon 部署同层（Windows 壳的环境引导职责），复用 `runWsl` 与 `leycode2:event` 通道，daemon 零改动 |
| 展示位置 | 设置页「关于」卡追加「Claude CLI」行（版本/未安装 + 安装/重检按钮）；未安装时首页额外显示提示卡，装好自动消失 |
| 安装窗口 | 模态 Dialog 两阶段：确认命令 →（同意后）黑底等宽滚动日志；**允许中断**（网络卡死兜底），不做后台化 |
| 检测时机 | 启动（WSL 就绪后）一次 + 安装结束后自动重检 + 设置页手动「重新检测」。不做周期轮询 |
| 更新/重装 | 非目标。已安装只显示版本，不提供升级入口（install.sh 重跑即升级，后续需要时给设置页加一个入口即可） |

## 二、契约扩展（`src/shared/contract.ts`）

```ts
// ---------- Claude CLI（WSL 内）----------

export interface ClaudeCliStatus {
  checking: boolean;   // 检测进行中（boot 触发或手动重检）
  installed: boolean;
  version: string;     // 解析自 `claude --version`，未安装/解析失败为 ""
  path: string;        // `command -v claude` 结果，未安装为 ""
  error: string;       // 检测过程本身失败（wsl 调用异常等）；未安装不算 error
}

export type ClaudeInstallPhase = "running" | "success" | "failed" | "cancelled";

export interface ClaudeInstallDone {
  phase: Exclude<ClaudeInstallPhase, "running">;
  exitCode: number | null;  // 超时/中断 kill 时为 null
  message: string;          // 结果一句话（含超时/curl 缺失等提示）
}
```

- `Bootstrap` 增加 `claudeCli: ClaudeCliStatus | null`（null = WSL 未就绪，无从检测）。
- `ClientEvents` 增加：
  - `claude_cli_status: ClaudeCliStatus`（检测开始/结束都广播，`checking` 区分）
  - `claude_install_output: { line: string; stream: "stdout" | "stderr" }`
  - `claude_install_done: ClaudeInstallDone`
- `IPC2` 增加 `CLAUDE_RECHECK` / `CLAUDE_INSTALL_START` / `CLAUDE_INSTALL_CANCEL`。
- `LeycodeApi` 增加：

```ts
claudeCli: {
  recheck(): Promise<ClaudeCliStatus>;
  installStart(): Promise<void>;   // 已有安装进行中 → reject
  installCancel(): Promise<void>;  // 无安装进行中 → 幂等静默
};
```

## 三、main 侧：新模块 `src/main/claude-cli.ts`

### 3.1 检测 `detectClaudeCli(log): Promise<ClaudeCliStatus>`

```
runWsl(["--exec", "bash", "-lc", "command -v claude && claude --version"], log)
```

- **必须 `bash -lc`（登录 shell）**：install.sh 装到 `~/.local/bin` 并靠 `.bashrc`/`.profile` 注入 PATH，`wsl --exec which claude` 非登录 shell 大概率找不到。
- 退出码非 0 → `installed: false`（`command -v` 未命中即整条失败），不设 error。
- 退出码 0 → 第一行为 path，其余行找版本；解析函数 `parseClaudeCliOutput(stdout)` 独立导出（好测）：取输出中第一个 `\d+\.\d+\.\d+` 样式 token 为 version；解析不出 version 仍算 installed（version=""）。
- `runWsl` 自身异常（超时等）→ `installed: false` + error 文案。

### 3.2 安装 `ClaudeInstaller`

> **修订（2026-07-07 实测）**：官方 install.sh 在第一行输出之前会用完全静默的 `curl -fsSL`
> 下载约 250MB 的 claude 二进制（本机实测 ~1.1MB/s ≈ 4 分钟零输出），裸跑 `curl | bash`
> 在 UI 与终端里都表现为假死。实际执行改为**分阶段包装脚本** `claudeInstallScript`：
> ① `curl -fsS -L` 单独下载 install.sh（错误可见，失败退出码 10）；② 执行前声明大下载，
> 后台 watcher 盯 `~/.claude/downloads` 每 3 秒汇报已下载 MB 数；③ trap + pkill 双保险清进程组。
> spawn 增加 `stdio: ["ignore", "pipe", "pipe"]`（stdin=/dev/null 防交互阻塞）；
> 确认页仍展示官方一行式命令（语义等效）。
>
> **修订 2（同日二次实测）**：官方流程实际下载**两次** 250MB——install.sh 下到
> `~/.claude/downloads`（可见增长）后，`claude install` 又在内存里重下一遍 native build，
> 仅完成时一次性写入 `~/.local/share/claude`（期间零输出零文件增长，实测 ~228s）。
> watcher 因此升级：两个目录都盯、数值去重不刷屏、静默 30s 输出带耗时的心跳行。

```
spawn("wsl.exe", ["-e", "bash", "-lc", claudeInstallScript],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WSL_UTF8: "1" } })
```

- stdout/stderr 各自按行切分（跨 chunk 拼接缓冲，`decodeWslOutput` 解码），逐行回调 `onLine(line, stream)`；每行同时写 main 文件日志（debug 级，截 500 字符）。
- **单例约束**：模块级持有当前 installer，重复 `start` 抛错（IPC 层透传给 renderer toast）。
- **超时**：30 分钟无退出 → kill + 按 failed 收尾，message 提示「安装超时（网络原因？）」（修订：原 10 分钟会误杀慢网络下的正常 250MB 下载）。
- **cancel()**：kill wsl.exe 子进程 + `runWsl(["--exec", "pkill", "-f", "claude.ai/install.sh"])` 兜底清 WSL 内残留（沿 daemon 孤儿清理模式；探针已证 kill wsl.exe 不传导进 WSL）。收尾 phase=cancelled。
- **收尾判定**（exit 事件）：
  - 退出码 0 → 自动重检；重检 `installed=true` → success（message 带版本号），否则 failed（「脚本执行成功但未检测到 claude，请查看日志」）。
  - 退出码非 0 → failed；若累计 stderr 含 `curl: command not found` / `curl: not found`，message 追加「请先在 WSL 内安装 curl（sudo apt install curl）」。
- 收尾后广播 `claude_install_done` + （重检路径）`claude_cli_status`，并推 timeline：开始 info「开始安装 Claude CLI」、success info「Claude CLI 安装成功 · vX.Y.Z」、failed error「Claude CLI 安装失败」（detail=message）。cancelled 推 info「安装已中断」。

### 3.3 boot 集成与 IPC（`index.ts` / `ipc.ts`）

- `Ctx` 增加 `claudeCli: ClaudeCliStatus | null` 与 `claudeInstaller: ClaudeInstaller | null`；`bootstrapOf()` 带出。
- `boot()` 中 WSL 探测成功后 **fire-and-forget** 触发检测（不 await，不阻塞 daemon 部署链路）：先广播 `checking: true`，完成后存 ctx + 广播结果。
- `RETRY_WSL`（reboot）路径同样会重新触发检测，行为自然一致。
- IPC handler：
  - `CLAUDE_RECHECK`：WSL 未就绪 → 抛错；否则广播 checking → 检测 → 存 ctx → 广播并返回。
  - `CLAUDE_INSTALL_START`：WSL 未就绪/已有安装中 → 抛错；创建 installer，行输出经 `ctx.send("claude_install_output", …)` 转发。
  - `CLAUDE_INSTALL_CANCEL`：转 `installer.cancel()`，无进行中则幂等返回。

## 四、renderer 侧

### 4.1 store（`app-store.tsx`）

- 状态：`claudeCli: ClaudeCliStatus | null`（初始取自 bootstrap，订阅 `claude_cli_status` 覆盖）。
- 安装 Dialog 的开合状态放 store（`claudeInstallOpen`），首页卡和设置页都能打开同一 Dialog。

### 4.2 安装对话框 `src/renderer/src/components/claude-install-dialog.tsx`

挂载于 `global-dialogs.tsx`。内部状态机 `confirm → running → done(success|failed|cancelled)`：

- **confirm**：标题「安装 Claude CLI」；正文说明将在 WSL（显示 `boot.wsl.distro`）内执行，代码块展示完整命令 `curl -fsSL https://claude.ai/install.sh | bash`；按钮「开始安装」/「取消」。未点「开始安装」前不发起任何进程——同意环节落在这里。
- **running**：黑底等宽日志区（`h-80 overflow-y-auto`，`font-mono text-xs`），订阅 `claude_install_output` 逐行追加，stderr 行暗红色；自动滚底，用户上滚则暂停并出现「回到底部」浮钮；行数上限 2000（超出丢头部，防内存）。常驻「中断安装」按钮（无需二次确认，install.sh 可安全重跑）。Esc/遮罩关闭禁用；右上角 × 弹确认「安装仍在进行，中断并关闭？」——关闭必先中断，不留状态不明的后台进程。
- **done**：收到 `claude_install_done`。success：绿色「安装成功 · vX.Y.Z」+「关闭」；failed：红色 message + 提示可查看 Windows 日志，按钮「重试」（回 running 重新 start）/「关闭」；cancelled：日志追加「已中断」，按钮「重试」/「关闭」。
- Dialog 打开期间组件常驻（不因路由切换卸载——global-dialogs 本就在布局外层）。

### 4.3 首页提示卡（`home.tsx`）

显隐条件（selector 进 `home-selectors.ts`，好测）：`claudeCli !== null && !checking && !installed && !error` → 显示。卡片：标题「未检测到 Claude CLI」，正文一句说明（Claude Code 需要它在 WSL 内运行），按钮「安装…」打开 Dialog。安装成功后 `claude_cli_status` 更新，卡自动消失。`error` 时不在首页打扰（设置页可见）。

### 4.4 设置页「关于」卡（`settings.tsx`）

在「daemon」行之后追加一行：

| 状态 | 展示 |
|---|---|
| checking | spinner + 「检测中…」 |
| installed | `vX.Y.Z · 已安装`（version 为空则仅「已安装」），hover title 显示 path |
| 未安装 | 「未安装」+ 按钮「安装…」 |
| error | 「检测失败」（hover 显示 error）|
| WSL 未就绪（null） | 「-」 |

行尾常驻「重新检测」小按钮（icon RefreshCw，checking 时禁用）。

## 五、错误处理汇总

| 场景 | 行为 |
|---|---|
| WSL 未就绪 | `claudeCli = null`，UI 显示「-」，重检/安装 IPC 抛错（前端按钮本就不可达） |
| 检测超时/异常 | `installed=false + error`，首页不打扰，设置页可见可重检 |
| 安装超时（30 分钟） | 主动 kill → failed「安装超时（网络原因？）」 |
| WSL 无 curl | failed + stderr 关键字识别，提示 `sudo apt install curl` |
| 退出码 0 但重检未装到 | failed「脚本执行成功但未检测到 claude」（防 PATH 未生效假阳性） |
| 重复点安装 | main 单例约束抛错 → toast |
| 安装中关窗 | 确认后中断再关，无后台残留 |

## 六、测试

- **`claude-cli.test.ts`（node 侧，vitest）**：
  - `parseClaudeCliOutput`：正常两行（path + `2.0.13 (Claude Code)`）、版本行缺失、多余 banner 行、空输出。
  - `ClaudeInstaller` 行切分：注入 fake child process（EventEmitter + 可写 stdout/stderr），验证跨 chunk 拆行、stderr 标记、exit 0/非 0 收尾、cancel 后 phase=cancelled、超时路径（fake timers）。
- **`home-selectors.test.ts` 追加**：提示卡显隐 selector 的四种输入（null/checking/installed/未安装+error）。
- **手测（Windows，追加进 README 手测清单）**：干净 WSL 全流程装一遍（确认→日志滚动→成功→版本上屏）、中途点中断、断网触发超时、装好后重启应用直接显示版本。

## 七、非目标

- 不做升级/重装入口（install.sh 重跑即升级，需要时一行按钮的事）。
- 不做周期轮询检测。
- 不做安装后台化（关窗=中断）。
- 不检测 Windows 原生 claude（产品定位即 WSL 内运行）。
- daemon / 中台协议零改动。
