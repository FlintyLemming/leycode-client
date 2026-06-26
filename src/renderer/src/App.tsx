import { useState } from "react";
import { Topbar, type TabKey } from "@/components/layout/topbar";
import { ClientStoreProvider } from "@/store/client-store";
import { HomePage } from "@/pages/home";
import { ConfigDefinePage } from "@/pages/config-define";
import { SettingsPage } from "@/pages/settings";

export default function App() {
  const [tab, setTab] = useState<TabKey>("home");
  return (
    <ClientStoreProvider>
      <div className="flex h-screen flex-col">
        <Topbar value={tab} onChange={setTab} />
        <main className="flex-1 overflow-y-auto p-6 scrollbar-thin">
          {tab === "home" && <HomePage />}
          {tab === "config-define" && <ConfigDefinePage />}
          {tab === "settings" && <SettingsPage />}
        </main>
      </div>
    </ClientStoreProvider>
  );
}
