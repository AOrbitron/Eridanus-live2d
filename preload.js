// 预加载脚本：通过 contextBridge 安全暴露受限桌面端能力给渲染层
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
  getConfig: () => ipcRenderer.invoke("live2d:get-config"),
  saveConfig: (patch) => ipcRenderer.invoke("live2d:save-config", patch),
  testLogin: (params) => ipcRenderer.invoke("live2d:test-login", params),
  silentRelogin: () => ipcRenderer.invoke("live2d:silent-relogin"),
  importWpk: (optionalPath) => ipcRenderer.invoke("live2d:import-wpk", optionalPath),
  importFolder: () => ipcRenderer.invoke("live2d:import-folder"),
  setLocalModel: (entryPath) => ipcRenderer.invoke("live2d:set-local-model", entryPath),
  captureScreen: () => ipcRenderer.invoke("live2d:copilot-capture"),
  checkCopilot: (intervalSec) => ipcRenderer.invoke("live2d:copilot-check", intervalSec),
  moveBy: (dx, dy) => ipcRenderer.send("live2d:move-by", dx, dy),
  resizeWindow: (width, height) => ipcRenderer.send("live2d:resize-window", width, height),
  setIgnoreMouse: (ignore) => ipcRenderer.send("live2d:set-ignore", ignore),
  hideWindow: () => ipcRenderer.send("live2d:hide"),
  quit: () => ipcRenderer.send("live2d:quit"),
  saveFile: (name, bytes) => ipcRenderer.invoke("live2d:save-bytes", name, bytes),
  showContextMenu: (menuState) => ipcRenderer.send("live2d:context-menu", menuState || {}),
  onMenuAction: (cb) => {
    if (typeof cb !== "function") return;
    ipcRenderer.on("live2d:menu-action", (_ev, action) => cb(action));
  },
  onVisibilityChange: (cb) => {
    if (typeof cb !== "function") return;
    ipcRenderer.on("live2d:visibility", (_ev, visible) => cb(Boolean(visible)));
  },
});
