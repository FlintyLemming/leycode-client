/** wsl.exe 输出的解码与解析（纯函数）。编码假设见 docs/win-probe.md。 */

export interface WslDistro {
  name: string;
  state: string;
  version: string;
  isDefault: boolean;
}

/** wsl.exe 默认输出 UTF-16LE；WSL_UTF8=1 时为 UTF-8。启发式判别双支持。 */
export function decodeWslOutput(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  const n = Math.min(buf.length, 256);
  let zeros = 0;
  for (let i = 1; i < n; i += 2) {
    if (buf[i] === 0) zeros++;
  }
  if (n >= 4 && zeros > n / 4) {
    return buf.toString("utf16le");
  }
  return buf.toString("utf8");
}

export function parseWslList(text: string): WslDistro[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\u0000/g, ""))
    .filter((l) => l.trim().length > 0);
  const out: WslDistro[] = [];
  for (const line of lines.slice(1)) { // 首行是表头（可能本地化，无法按词匹配）
    const isDefault = line.trimStart().startsWith("*");
    const cols = line.replace("*", " ").trim().split(/\s+/);
    if (!cols[0]) continue;
    out.push({ name: cols[0], state: cols[1] ?? "", version: cols[2] ?? "", isDefault });
  }
  return out;
}

export function parseDaemonVersion(stdout: string): string {
  const m = /^leycode-daemon\s+(\S+)/.exec(stdout.trim());
  return m ? m[1] : "";
}
