import { useEffect, useState } from "react";
import { Topbar, type TabKey } from "@/components/layout/topbar";
import { ClientStoreProvider } from "@/store/client-store";
import { ToastHost } from "@/components/toast";
import { HomePage } from "@/pages/home";
import { ConfigDefinePage } from "@/pages/config-define";
import { SettingsPage } from "@/pages/settings";

export default function App() {
  return (
    <ClientStoreProvider>
      <Shell />
      <ToastHost />
    </ClientStoreProvider>
  );
}

function Shell() {
  const [tab, setTab] = useState<TabKey>("home");

  useEffect(() => {
    // 点击系统通知时 main 会 send focus-announcement，这里切到首页（旧 mock API，局部断言）
    const bridge = (window as unknown as { leycode?: import("@shared/types").LeycodeApi }).leycode;
    bridge?.onFocusAnnouncement?.(() => setTab("home"));
  }, []);

  return (
    <div className="flex h-screen flex-col">
      <Topbar value={tab} onChange={setTab} />
      <main className="flex-1 overflow-y-auto p-6 scrollbar-thin">
        {tab === "home" && <HomePage />}
        {tab === "config-define" && <ConfigDefinePage />}
        {tab === "settings" && <SettingsPage />}
      </main>
    </div>
  );
}
