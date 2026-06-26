import { Boxes, Cog, Home, Settings } from "lucide-react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

export type TabKey = "home" | "config-define" | "settings";

const TABS: { key: TabKey; label: string; icon: typeof Home }[] = [
  { key: "home", label: "首页", icon: Home },
  { key: "config-define", label: "配置定义", icon: Boxes },
  { key: "settings", label: "设置", icon: Settings },
];

export function Topbar({
  value,
  onChange,
}: {
  value: TabKey;
  onChange: (k: TabKey) => void;
}) {
  return (
    <header className="flex items-center gap-4 border-b border-border bg-background px-6 py-3">
      <div className="flex items-center gap-2">
        <Cog className="h-5 w-5 text-foreground" />
        <span className="text-sm font-semibold tracking-tight text-foreground">
          Leycode Companion
        </span>
      </div>
      <Tabs value={value} onValueChange={(v) => onChange(v as TabKey)}>
        <TabsList>
          {TABS.map(({ key, label, icon: Icon }) => (
            <TabsTrigger key={key} value={key}>
              <Icon className="h-4 w-4" />
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
    </header>
  );
}
