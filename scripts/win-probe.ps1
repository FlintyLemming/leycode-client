# Leycode Windows/WSL 环境探针
# 运行：powershell -ExecutionPolicy Bypass -File scripts\win-probe.ps1
# 结束后把当前目录生成的 leycode-win-probe-report.txt 全文发回开发者。
$ErrorActionPreference = "Continue"
$report = Join-Path (Get-Location) "leycode-win-probe-report.txt"
"Leycode win-probe $(Get-Date -Format o)" | Out-File $report -Encoding utf8

function Section($name, [scriptblock]$script) {
  "`n===== $name =====" | Out-File $report -Append -Encoding utf8
  Write-Host "probing: $name"
  try { & $script 2>&1 | Out-String | Out-File $report -Append -Encoding utf8 }
  catch { "EXCEPTION: $_" | Out-File $report -Append -Encoding utf8 }
}

Section "os-version" {
  [System.Environment]::OSVersion.VersionString
  (Get-CimInstance Win32_OperatingSystem).Caption
}
Section "wsl --version" { wsl.exe --version }
Section "wsl --status" { wsl.exe --status }

# 关键验证 1：wsl -l -v 默认输出编码（历史上是 UTF-16LE）
Section "wsl -l -v raw bytes (hex, first 96)" {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "wsl.exe"; $psi.Arguments = "-l -v"
  $psi.RedirectStandardOutput = $true; $psi.UseShellExecute = $false
  $proc = [System.Diagnostics.Process]::Start($psi)
  $ms = New-Object System.IO.MemoryStream
  $proc.StandardOutput.BaseStream.CopyTo($ms); $proc.WaitForExit()
  $bytes = $ms.ToArray()
  "bytes total: $($bytes.Length)"
  if ($bytes.Length -gt 0) {
    ($bytes[0..([Math]::Min(95, $bytes.Length - 1))] | ForEach-Object { $_.ToString("x2") }) -join " "
  }
}

# 关键验证 2：WSL_UTF8=1 是否让输出变 UTF-8（客户端主路径依赖它）
Section "WSL_UTF8=1 wsl -l -v" {
  $env:WSL_UTF8 = "1"
  wsl.exe -l -v
  Remove-Item Env:WSL_UTF8 -ErrorAction SilentlyContinue
}

# 关键验证 3：home 探测（--exec 不经 shell）
Section "wsl --exec sh -c printf HOME" { wsl.exe --exec /bin/sh -c 'printf %s "$HOME"' }
Section "uname -a / -m" { wsl.exe --exec uname -a; wsl.exe --exec uname -m }

# 关键验证 4：路径转换（普通盘符与 \\wsl$ UNC 两种）
Section "wslpath -u C:\Users" { wsl.exe -e wslpath -u "C:\Users" }
Section "wslpath -u UNC(\\wsl$)" {
  $env:WSL_UTF8 = "1"
  $distro = (wsl.exe -l -q | Where-Object { $_.Trim() } | Select-Object -First 1).Trim()
  Remove-Item Env:WSL_UTF8 -ErrorAction SilentlyContinue
  "distro=[$distro]"
  wsl.exe -e wslpath -u "\\wsl$\$distro\home"
}

# 关键验证 5：部署链路（mkdir + install 到 ~/.leycode/bin）
Section "deploy simulation" {
  wsl.exe -e sh -c 'mkdir -p ~/.leycode/bin && echo probe > /tmp/leyprobe && install -m 0755 /tmp/leyprobe ~/.leycode/bin/leyprobe && ls -l ~/.leycode/bin/leyprobe && rm ~/.leycode/bin/leyprobe /tmp/leyprobe && echo DEPLOY_OK'
}

# 关键验证 6：pkill 兜底可用性
Section "pkill availability" { wsl.exe -e sh -c 'command -v pkill && pkill --version 2>&1 | head -1' }

# 关键验证 7：管道回环（编码 + 行尾）
Section "pipe roundtrip via cat" { "hello-中文-123" | wsl.exe --exec cat }

Section "node for stdio probe" { node --version }

Write-Host "`n完成。请把 $report 全文发回。"
