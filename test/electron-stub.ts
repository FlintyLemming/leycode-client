/** vitest 用 electron 桩：满足 tray/notify 等模块的顶层 import，测试只触达纯函数。 */
export const app = {};
export const Menu = { buildFromTemplate: () => ({}) };
export class Tray {}
export class Notification {
  static isSupported(): boolean {
    return false;
  }
}
export const nativeImage = { createFromPath: () => ({}) };
export const shell = {};
export const clipboard = {};
export const dialog = {};
export const ipcMain = { handle: () => {}, on: () => {} };
