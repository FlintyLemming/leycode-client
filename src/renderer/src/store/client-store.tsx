import { createContext, useContext, useEffect, useReducer, type ReactNode } from "react";
import type {
  ClientState,
  Announcement,
  SyncEvent,
  ClientSettings,
  ProfileEditable,
} from "@shared/types";
import { seedState } from "@shared/seed";
import { toast } from "@/components/toast";

type Action =
  | { type: "init"; state: ClientState }
  | { type: "announcement"; announcement: Announcement }
  | { type: "syncEvent"; event: SyncEvent }
  | { type: "syncNow" }
  | { type: "applyTemp"; diff: Partial<ProfileEditable> }
  | { type: "revertTemp" }
  | { type: "saveSettings"; settings: ClientSettings }
  | { type: "injectCritical" };

// renderer 侧 reducer 只是镜像：真实状态在 main，这里乐观更新 + IPC 推送对齐
function reducer(state: ClientState | null, action: Action): ClientState | null {
  switch (action.type) {
    case "init":
      return action.state;
    case "announcement":
      return state ? { ...state, announcements: [action.announcement, ...state.announcements] } : state;
    case "syncEvent":
      return state ? { ...state, syncEvents: [action.event, ...state.syncEvents].slice(0, 50) } : state;
    case "syncNow":
    case "applyTemp":
    case "revertTemp":
    case "saveSettings":
    case "injectCritical":
      // 这些由 main 推送的实际状态覆盖，renderer 不本地计算
      return state;
    default:
      return state;
  }
}

interface StoreCtx {
  state: ClientState;
  dispatch: (a: Action) => Promise<void>;
}

const Ctx = createContext<StoreCtx | null>(null);

// 旧 mock API：window.leycode 的全局声明已让位给 @shared/contract 正式契约，此处局部取用
const mockApi = () => (window as unknown as { leycode?: import("@shared/types").LeycodeApi }).leycode;

export function ClientStoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, null);

  useEffect(() => {
    let cancelled = false;
    const api = mockApi();
    if (!api) {
      // 非 Electron 环境（如纯浏览器调试）无 preload 注入，静默用 seed 兜底
      return;
    }
    (async () => {
      try {
        const res = await api.getInitialState();
        if (!cancelled && res.ok && res.data) dispatch({ type: "init", state: res.data });
      } catch {
        // IPC 失败时保持 seed 兜底，不阻塞渲染
      }
    })();

    api.onAnnouncement((a) => dispatch({ type: "announcement", announcement: a }));
    api.onSyncEvent((e) => dispatch({ type: "syncEvent", event: e }));

    return () => {
      cancelled = true;
    };
  }, []);

  const api: StoreCtx = {
    state: state ?? seedState, // 首次渲染前用 seed 兜底，避免空指针
    dispatch: async (a) => {
      // init/announcement/syncEvent 是 main 主动推送触发的镜像 action，
      // 不触发 IPC，也不需要回拉（state 已由 reducer 更新）。
      if (a.type === "init" || a.type === "announcement" || a.type === "syncEvent") {
        dispatch(a);
        return;
      }
      const bridge = mockApi();
      if (!bridge) return;
      try {
        switch (a.type) {
          case "syncNow":
            await bridge.syncNow();
            break;
          case "applyTemp":
            await bridge.applyTempOverrides(a.diff);
            break;
          case "revertTemp":
            await bridge.revertTempOverrides();
            break;
          case "saveSettings":
            await bridge.saveSettings(a.settings);
            break;
          case "injectCritical":
            await bridge.injectCriticalAnnouncement();
            toast({ variant: "info", title: "已注入 critical 公告", description: "系统通知与托盘红点应已触发" });
            break;
        }
      } catch (err) {
        toast({ variant: "error", title: "操作失败", description: String(err) });
        return;
      }
      // action 改变了 main 状态后，回拉全量对齐 renderer 镜像。
      const res = await bridge.getInitialState();
      if (res.ok && res.data) dispatch({ type: "init", state: res.data });
    },
  };

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useClientStore(): StoreCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useClientStore 必须在 ClientStoreProvider 内使用");
  return c;
}
