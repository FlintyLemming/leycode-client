import { useEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { CLAUDE_INSTALL_COMMAND, type ClaudeInstallDone } from "@shared/contract";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useApp } from "@/store/app-store";

type Phase = "confirm" | "running" | ClaudeInstallDone["phase"];
interface LogLine { id: number; text: string; stream: "stdout" | "stderr" }

const MAX_LINES = 2000;

/** 全局安装对话框：confirm（同意环节）→ running（滚动日志，可中断）→ done。 */
export function ClaudeInstallDialog() {
  const { api, boot, claudeInstallOpen, setClaudeInstallOpen } = useApp();
  const [phase, setPhase] = useState<Phase>("confirm");
  const [lines, setLines] = useState<LogLine[]>([]);
  const [doneMsg, setDoneMsg] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const [stick, setStick] = useState(true); // 自动滚底；用户上滚即暂停
  const boxRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);

  const running = phase === "running";

  useEffect(() => {
    if (!api || !claudeInstallOpen) return;
    const subs = [
      api.on("claude_install_output", ({ line, stream }) =>
        setLines((ls) => [...ls, { id: nextId.current++, text: line, stream }].slice(-MAX_LINES)),
      ),
      api.on("claude_install_done", (d) => {
        setPhase(d.phase);
        setDoneMsg(d.message);
      }),
    ];
    return () => subs.forEach((u) => u());
  }, [api, claudeInstallOpen]);

  useEffect(() => {
    if (stick && boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [lines, stick]);

  if (!api) return null;

  const close = () => {
    setClaudeInstallOpen(false);
    setPhase("confirm");
    setLines([]);
    setDoneMsg("");
    setConfirmClose(false);
    setStick(true);
  };

  const start = () => {
    setLines([]);
    setDoneMsg("");
    setStick(true);
    setPhase("running");
    api.claudeCli.installStart().catch((e: Error) => {
      setPhase("failed");
      setDoneMsg(e.message);
    });
  };

  const onScroll = () => {
    const el = boxRef.current;
    if (el) setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  return (
    <>
      <Dialog open={claudeInstallOpen} onOpenChange={(o) => !o && (running ? setConfirmClose(true) : close())}>
        <DialogContent
          className="max-w-2xl"
          onEscapeKeyDown={(e) => running && e.preventDefault()}
          onPointerDownOutside={(e) => running && e.preventDefault()}
        >
          <DialogHeader><DialogTitle>安装 Claude CLI</DialogTitle></DialogHeader>

          {phase === "confirm" ? (
            <div className="space-y-3 text-sm">
              <p className="text-muted-foreground">
                将在 WSL（{boot?.wsl?.distro || "-"}）内执行官方安装脚本，安装到当前用户目录：
              </p>
              <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">{CLAUDE_INSTALL_COMMAND}</pre>
              <p className="text-xs text-muted-foreground">
                官方安装流程共需下载两段约 250MB 组件（约 500MB 流量），整体通常 5-15 分钟；
                第一段有实时进度，第二段官方脚本无进度可显示，客户端会定期提示仍在执行。
              </p>
            </div>
          ) : (
            <div className="relative">
              <div
                ref={boxRef}
                onScroll={onScroll}
                className="h-80 overflow-y-auto rounded-md bg-zinc-950 p-3 font-mono text-xs leading-5 text-zinc-200"
              >
                {lines.map((l) => (
                  <div key={l.id} className={l.stream === "stderr" ? "text-red-400" : undefined}>
                    {l.text || " "}
                  </div>
                ))}
                {running && lines.length === 0 && <div className="text-zinc-500">正在启动安装脚本…</div>}
              </div>
              {!stick && (
                <Button
                  size="sm"
                  variant="outline"
                  className="absolute bottom-2 right-2"
                  onClick={() => {
                    setStick(true);
                    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
                  }}
                >
                  <ArrowDown className="mr-1 h-3 w-3" /> 回到底部
                </Button>
              )}
            </div>
          )}

          {phase === "success" && <p className="text-sm text-green-600">{doneMsg}</p>}
          {phase === "failed" && (
            <p className="text-sm text-destructive">{doneMsg}（可在设置页打开 Windows 日志查看详情）</p>
          )}
          {phase === "cancelled" && <p className="text-sm text-muted-foreground">{doneMsg}</p>}

          <DialogFooter>
            {phase === "confirm" && (
              <>
                <Button variant="outline" onClick={close}>取消</Button>
                <Button onClick={start}>开始安装</Button>
              </>
            )}
            {running && (
              <Button variant="outline" onClick={() => void api.claudeCli.installCancel()}>
                <span className="mr-1.5 inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
                中断安装
              </Button>
            )}
            {(phase === "failed" || phase === "cancelled") && (
              <>
                <Button variant="outline" onClick={close}>关闭</Button>
                <Button onClick={start}>重试</Button>
              </>
            )}
            {phase === "success" && <Button onClick={close}>关闭</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 安装中点 ×：关闭必先中断，不留状态不明的后台进程 */}
      <Dialog open={confirmClose} onOpenChange={setConfirmClose}>
        <DialogContent>
          <DialogHeader><DialogTitle>中断并关闭？</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">安装仍在进行。关闭窗口将中断安装（之后可重试）。</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmClose(false)}>继续安装</Button>
            <Button
              variant="error"
              onClick={() => void api.claudeCli.installCancel().finally(close)}
            >
              中断并关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
