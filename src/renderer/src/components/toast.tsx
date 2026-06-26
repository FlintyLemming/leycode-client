import { useEffect, useState } from "react";
import { CheckCircle2, AlertCircle, Info, X } from "lucide-react";
import { cn } from "@/lib/utils";

export interface ToastItem {
  id: number;
  title: string;
  description?: string;
  variant: "success" | "error" | "info";
}

let nextId = 1;
let pushExternal: ((t: Omit<ToastItem, "id">) => void) | null = null;

export function toast(t: Omit<ToastItem, "id">): void {
  pushExternal?.(t);
}

export function ToastHost() {
  const [items, setItems] = useState<ToastItem[]>([]);

  useEffect(() => {
    pushExternal = (t) => {
      const id = nextId++;
      setItems((prev) => [...prev, { ...t, id }]);
      setTimeout(() => setItems((prev) => prev.filter((x) => x.id !== id)), 4000);
    };
    return () => { pushExternal = null; };
  }, []);

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col gap-2">
      {items.map((t) => {
        const Icon = t.variant === "success" ? CheckCircle2 : t.variant === "error" ? AlertCircle : Info;
        const tone =
          t.variant === "success" ? "border-green-700 text-green-700"
            : t.variant === "error" ? "border-red-700 text-red-700"
              : "border-blue-700 text-blue-700";
        return (
          <div
            key={t.id}
            className={cn(
              "pointer-events-auto flex w-80 items-start gap-2 rounded-md border border-border bg-background p-3 shadow-popover animate-fade-in",
              tone,
            )}
          >
            <Icon className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="flex-1">
              <p className="text-sm font-medium text-foreground">{t.title}</p>
              {t.description && <p className="text-xs text-muted-foreground">{t.description}</p>}
            </div>
            <button
              className="text-muted-foreground hover:text-foreground"
              onClick={() => setItems((prev) => prev.filter((x) => x.id !== t.id))}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
