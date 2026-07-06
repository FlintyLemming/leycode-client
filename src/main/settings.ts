/** 本机设置（Windows 侧 userData/settings.json）——只存非机密。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { LocalSettings } from "@shared/contract";

export const DEFAULT_SETTINGS: LocalSettings = {
  hubUrl: "http://127.0.0.1:3000", // 开发默认 = hub dev 端口；正式环境登录页可改
  autoLaunch: false,
  closeBehavior: "minimize",
  notifyLevel: "all",
};

export class SettingsStore {
  private current: LocalSettings;

  constructor(private file: string) {
    this.current = { ...DEFAULT_SETTINGS };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<LocalSettings>;
      this.current = { ...DEFAULT_SETTINGS, ...parsed };
    } catch {
      /* 缺文件或坏文件 → 默认值 */
    }
  }

  get(): LocalSettings {
    return { ...this.current };
  }

  set(patch: Partial<LocalSettings>): LocalSettings {
    this.current = { ...this.current, ...patch };
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.current, null, 2));
    renameSync(tmp, this.file);
    return this.get();
  }
}
