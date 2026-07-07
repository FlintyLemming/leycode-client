import { useEffect, useState } from "react";
import { AppProvider, useApp } from "@/store/app-store";
import { ToastHost } from "@/components/toast";
import {
  BootingGate, DaemonDownGate, LoginGate, NoBridgeGate,
  RegisteringGate, SelectGroupGate, WaitingBrowserGate, WslMissingGate,
} from "@/pages/gate";
import HomePage from "@/pages/home";
import ConfigPage from "@/pages/config";
import SettingsPage from "@/pages/settings";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AuthInvalidBanner, InitialApplyDialog } from "@/components/global-dialogs";
import { ClaudeInstallDialog } from "@/components/claude-install-dialog";

type Tab = "home" | "config" | "settings";

function MainShell() {
  const [tab, setTab] = useState<Tab>("home");
  const { api } = useApp();
  // 通知点击跳 tab
  useEffect(() => api?.on("focus_tab", ({ tab: t }) => setTab(t)), [api]);
  return (
    <div className="min-h-screen bg-background">
      <AuthInvalidBanner />
      <header className="flex items-center justify-between border-b px-6 py-3">
        <div className="font-semibold">Leycode 客户端</div>
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            <TabsTrigger value="home">首页</TabsTrigger>
            <TabsTrigger value="config">配置</TabsTrigger>
            <TabsTrigger value="settings">设置</TabsTrigger>
          </TabsList>
        </Tabs>
      </header>
      <main className="p-6">
        {tab === "home" && <HomePage />}
        {tab === "config" && <ConfigPage />}
        {tab === "settings" && <SettingsPage />}
      </main>
      <InitialApplyDialog />
      <ClaudeInstallDialog />
    </div>
  );
}

function Gate() {
  const { api, boot, login, phase, refreshBootstrap } = useApp();
  const [loginError, setLoginError] = useState("");
  const [busy, setBusy] = useState(false);

  switch (phase) {
    case "no-bridge":
      return <NoBridgeGate />;
    case "booting":
      return <BootingGate />;
    case "wsl-missing":
      return (
        <WslMissingGate
          status={boot!.wsl!}
          onRetry={() => void api!.retryWsl().then(() => refreshBootstrap())}
          onOpenLogs={() => void api!.system.openLogsDir("main")}
        />
      );
    case "daemon-down":
      return <DaemonDownGate onOpenLogs={() => void api!.system.openLogsDir("daemon")} />;
    case "login":
      return (
        <LoginGate
          hubUrl={boot!.settings.hubUrl}
          error={loginError || (login.phase === "error" ? login.error ?? "" : "")}
          busy={busy}
          onChangeHubUrl={(v) => void api!.settings.set({ hubUrl: v }).then(() => refreshBootstrap())}
          onLogin={() => {
            setBusy(true);
            setLoginError("");
            api!.login.start()
              .catch((e: Error) => setLoginError(e.message))
              .finally(() => setBusy(false));
          }}
        />
      );
    case "login-flow":
      return <WaitingBrowserGate onCancel={() => void api!.login.cancel()} />;
    case "select-group":
      return (
        <SelectGroupGate
          groups={login.groups ?? []}
          onChoose={(id) => void api!.login.chooseGroup(id)}
          onCancel={() => void api!.login.cancel()}
        />
      );
    case "registering":
      return <RegisteringGate />;
    case "main":
      return <MainShell />;
  }
}

export default function App() {
  return (
    <AppProvider>
      <Gate />
      <ToastHost />
    </AppProvider>
  );
}
