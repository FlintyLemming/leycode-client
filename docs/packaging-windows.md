# Windows 打包指南（在 Windows 电脑上执行）

产物：`release/Leycode-<version>-portable-x64.exe`（免安装单文件，内含 WSL 侧 daemon）。

> 为什么要在 Windows 上打：electron-builder 的 NSIS 工具链只有 x86-64 预编译二进制，
> arm64 Linux 开发机跑不了；Windows 上原生打包最省事，产物也可就地手测。

## 一、前置依赖

| 工具 | 版本 | 用途 | 验证命令 |
|---|---|---|---|
| Node.js | ≥ 20 | 构建 Electron 壳 + 运行打包 | `node --version` |
| Go | ≥ 1.22 | 交叉编译 WSL daemon（GOOS=linux，无需 WSL/Linux 环境） | `go version` |
| Git | 任意 | 拉代码 | `git --version` |

不需要管理员权限；不需要预先安装 WSL（打包只是交叉编译，运行时才需要 WSL）。

## 二、打包步骤

在 PowerShell / CMD 中：

```powershell
git clone <本仓库地址> leycode-client
cd leycode-client

npm install
# 若你的 npm 带 install-scripts 审批机制并提示待批准，执行：
#   npm approve-scripts electron electron-winstaller esbuild
# 然后 npm rebuild electron esbuild（标准 npm 无此步骤，跳过即可）

npm run dist:win
```

`dist:win` 内部依次做三件事：

1. `build:daemon` — `go build`（GOOS=linux GOARCH=amd64 CGO off）产出
   `resources/daemon/leycode-daemon-linux-x64`，版本号注入自 package.json 的 `version`
2. `npm run build` — electron-vite 构建 main/preload/renderer 到 `out/`
3. `electron-builder --win --x64` — 打 portable exe，daemon 二进制经
   `extraResources` 进入 `resources/daemon/`

## 三、产物与验证

- 单文件：`release/Leycode-<version>-portable-x64.exe`
- 解包目录：`release/win-unpacked/`（调试用，可直接跑 `Leycode.exe`）

打完先自查：

```powershell
# daemon 是否随包携带（应输出文件名）
dir release\win-unpacked\resources\daemon\
```

然后双击 exe：应出现主窗口并进入 WSL 检测（无 WSL 的机器显示安装引导，属预期）。
完整验收走 README「手测清单」章节。

## 四、网络慢 / 下载失败的镜像设置（国内常用）

打包首次运行要下载 Electron 二进制与 electron-builder 工具链（NSIS、winCodeSign 等），
默认走 GitHub，慢或失败时先设镜像再重跑：

```powershell
# PowerShell 会话内生效
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
# Go 模块代理（build:daemon 拉依赖用）
$env:GOPROXY = "https://goproxy.cn,direct"

npm run dist:win
```

## 五、常见问题

- **杀毒/SmartScreen 拦截**：exe 未做代码签名，首次运行会有「未知发布者」提示，
  选「仍要运行」。内部分发可忽略；正式对外分发再考虑签名证书。
- **electron-builder 提示 author missed**：仅警告，不影响产物。
- **改版本号**：改 package.json 的 `version` 后重新 `npm run dist:win` 即可——
  该版本同时注入 daemon（`--version` 输出）与客户端「关于」页，部署比对逻辑依赖两者一致，
  不要手动只改一侧。
- **只想快速验证不打单文件**：`npm run dist:win:dir` 只产 `release/win-unpacked/`，快很多。
