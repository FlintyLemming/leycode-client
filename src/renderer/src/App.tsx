import { useState } from "react";
import { Topbar, type TabKey } from "@/components/layout/topbar";

export default function App() {
  const [tab, setTab] = useState<TabKey>("home");
  return (
    <div className="flex h-screen flex-col">
      <Topbar value={tab} onChange={setTab} />
      <main className="flex-1 overflow-y-auto p-6 scrollbar-thin">
        <p className="text-sm text-muted-foreground">
          当前 tab：{tab}（占位，后续 Task 接入）
        </p>
      </main>
    </div>
  );
}
