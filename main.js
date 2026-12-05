// Eridanus Live2D 独立客户端主进程：
// - 支持连接本地或公网 Eridanus :5007（WebUI 账号密码 / Live2D 口令鉴权）
// - 内置纯 Node.js .wpk / .lpk 解包器，无需本地部署 Eridanus 后端或 Python
// - 本地屏幕感知采集器，连接远程服务器时实时上传当前电脑画面给副驾驶
const { app, BrowserWindow, ipcMain, screen, dialog, Menu, Tray, nativeImage, session } = require("electron");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { extractWpkOrLpk } = require("./lib/wpk_unpacker");
const { captureDesktopScreen, ProactiveThrottle } = require("./lib/screen_capture");
const { sha3_256 } = require("./lib/sha3");

// 允许无用户手势自动播放 Web Audio，确保主动观察与实时回复的 TTS 100% 自动出声
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
}

const DEFAULT_CONFIG = {
  server_url: "http://127.0.0.1:5007",
  auth_mode: "webui", // "webui" | "live2d"
  account: "",
  password: "",
  live2d_password: "",
  remember_credentials: false,
  auth_token: "",
  model_source: "auto", // "auto" | "local" | "remote"
  current_model_id: "",
  custom_model_dirs: [],
  tts: {
    enable: true,
    speaker: "",
    volume: 1.0,
    direct_url: "",
    api_key: "",
  },
  interaction: {
    gaze_tracking: true,
    auto_idle: true,
    hit_areas: true,
    motion_sound: true,
    suppress_model_media: true,
    key_triggers: true,
    chat_mode: "private",
    copilot_chat: true,
    copilot_proactive: false,
    copilot_interval_sec: 45,
  },
  window: {
    width: 520,
    height: 680,
    scale: 0.22,
    always_on_top: true,
    x: null,
    y: null,
  },
};

function getConfigPath() {
  return path.join(app.getPath("userData"), "desktop_config.json");
}

function getModelsDir() {
  const d = path.join(app.getPath("userData"), "models");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function mergeConfig(base, over) {
  const b = base || {};
  const o = over || {};
  return {
    ...b,
    ...o,
    tts: { ...(b.tts || {}), ...(o.tts || {}) },
    interaction: { ...(b.interaction || {}), ...(o.interaction || {}) },
    window: { ...(b.window || {}), ...(o.window || {}) },
    custom_model_dirs: Array.isArray(o.custom_model_dirs) ? o.custom_model_dirs : (b.custom_model_dirs || []),
  };
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(getConfigPath(), "utf8");
    return mergeConfig(DEFAULT_CONFIG, JSON.parse(raw));
  } catch (err) {
    return mergeConfig(DEFAULT_CONFIG, {});
  }
}

function saveConfig(cfg) {
  const clean = mergeConfig(DEFAULT_CONFIG, cfg);
  if (clean.tts && clean.tts.direct_url) {
    let du = String(clean.tts.direct_url).trim().replace(/\/+$/, "");
    if (du && !/^https?:\/\//i.test(du)) du = "http://" + du;
    clean.tts.direct_url = du;
  }
  const toPersist = mergeConfig(clean, {});
  if (!toPersist.remember_credentials) {
    toPersist.password = "";
    toPersist.live2d_password = "";
  }
  fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true });
  fs.writeFileSync(getConfigPath(), JSON.stringify(toPersist, null, 2), "utf8");
  return clean;
}

function normalizeServerUrl(raw) {
  let u = String(raw || "").trim().replace(/\/+$/, "");
  if (!u) return "http://127.0.0.1:5007";
  if (!/^https?:\/\//i.test(u)) u = "http://" + u;
  return u;
}

function findModelEntriesIn(dirPath) {
  const results = [];
  if (!dirPath || !fs.existsSync(dirPath)) return results;
  const walk = (cur, depth) => {
    if (depth > 5) return;
    let items;
    try { items = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { return; }
    const modelFiles = items
      .filter((it) => it.isFile() && (it.name.endsWith(".model3.json") || it.name === "model.json"))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (modelFiles.length) {
      const pick = modelFiles.find((f) => !f.name.endsWith(".eridanus.model3.json")) || modelFiles[0];
      results.push(path.join(cur, pick.name));
      return;
    }
    for (const it of items) {
      if (it.isDirectory() && !it.name.startsWith(".")) {
        walk(path.join(cur, it.name), depth + 1);
      }
    }
  };
  walk(dirPath, 0);
  return results;
}

function getBundledModelsDir() {
  if (app.isPackaged && process.resourcesPath) {
    const unpacked = path.join(process.resourcesPath, "app.asar.unpacked", "models");
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return path.join(__dirname, "models");
}

function listLocalModels(cfg) {
  const models = [];
  const seen = new Set();
  const scanRoot = (rootDir, sourceLabel) => {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    let entries;
    try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(rootDir, ent.name);
      const found = findModelEntriesIn(full);
      for (const entryPath of found) {
        if (seen.has(entryPath)) continue;
        seen.add(entryPath);
        models.push({
          id: entryPath,
          name: ent.name,
          entryPath,
          source: sourceLabel,
        });
      }
    }
  };

  scanRoot(getModelsDir(), "local");
  scanRoot(getBundledModelsDir(), "bundled");
  for (const custom of (cfg.custom_model_dirs || [])) {
    const found = findModelEntriesIn(custom);
    for (const entryPath of found) {
      if (seen.has(entryPath)) continue;
      seen.add(entryPath);
      models.push({
        id: entryPath,
        name: path.basename(path.dirname(entryPath)) || path.basename(entryPath),
        entryPath,
        source: "custom",
      });
    }
  }
  // 优先默认选中内置「爱莉莎」，保证首次打开即显示默认角色形象
  models.sort((a, b) => {
    const pa = a.name.includes("爱莉莎") ? 0 : 1;
    const pb = b.name.includes("爱莉莎") ? 0 : 1;
    return pa - pb;
  });
  return models;
}

const activeHeaderBridge = { host: "", origin: "", cookieName: "auth_token", token: "" };
let headerBridgeInstalled = false;

function ensureServerHeaderBridge() {
  if (headerBridgeInstalled) return;
  headerBridgeInstalled = true;
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const hdrs = { ...details.requestHeaders };
    if (activeHeaderBridge.host && activeHeaderBridge.token) {
      try {
        const u = new URL(details.url);
        if (u.host === activeHeaderBridge.host) {
          if (activeHeaderBridge.origin) hdrs["Origin"] = activeHeaderBridge.origin;
          hdrs["Authorization"] = `Bearer ${activeHeaderBridge.token}`;
          hdrs["X-Auth-Token"] = activeHeaderBridge.token;
          const cookiePair = `${activeHeaderBridge.cookieName}=${activeHeaderBridge.token}`;
          const prevCookie = hdrs["Cookie"] || hdrs["cookie"] || "";
          delete hdrs["cookie"];
          const filtered = prevCookie
            .split(";")
            .map((p) => p.trim())
            .filter((p) => p && !p.startsWith(`${activeHeaderBridge.cookieName}=`));
          filtered.push(cookiePair);
          hdrs["Cookie"] = filtered.join("; ");
        }
      } catch (e) { /* ignore malformed URL */ }
    }
    callback({ requestHeaders: hdrs });
  });
}

async function applyAuthCookieToSession(serverUrl, authMode, token) {
  const base = normalizeServerUrl(serverUrl);
  const cookieName = authMode === "live2d" ? "eridanus_live2d_auth" : "auth_token";
  try {
    const u = new URL(base);
    activeHeaderBridge.host = u.host;
    activeHeaderBridge.origin = u.origin;
    activeHeaderBridge.cookieName = cookieName;
    activeHeaderBridge.token = String(token || "");
  } catch (e) { /* ignore */ }
  ensureServerHeaderBridge();

  if (!token) return;
  try {
    await session.defaultSession.cookies.set({
      url: base,
      name: cookieName,
      value: token,
      path: "/",
    });
  } catch (e) { /* ignore cookie failure when header bridge is active */ }
}

function sha3_256Hex(text) {
  return sha3_256(String(text || ""));
}

async function loginWebUIWithFallback(base, account, password) {
  const rawPwd = String(password || "");
  const isSha3Hex = /^[0-9a-f]{64}$/i.test(rawPwd);
  const candidates = isSha3Hex ? [rawPwd] : [sha3_256Hex(rawPwd), rawPwd];
  let lastErr = "WebUI 登录失败";

  for (const pwdPayload of candidates) {
    const resp = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: String(account || ""), password: pwdPayload }),
    });
    const text = await resp.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e) { /* html/proxy error */ }
    if (resp.ok && !data.error && data.auth_token) {
      return { ok: true, token: data.auth_token };
    }
    lastErr = data.error
      ? (data.error === "Failed" ? "账号或密码错误" : String(data.error))
      : `WebUI 登录失败 (HTTP ${resp.status})`;
  }
  return { ok: false, error: lastErr };
}

async function authenticateAndProbe(params) {
  const base = normalizeServerUrl(params.server_url);
  const authMode = params.auth_mode === "live2d" ? "live2d" : "webui";
  let token = String(params.auth_token || "").trim();
  const started = Date.now();

  if (authMode === "webui" && (params.account || params.password)) {
    const loginRes = await loginWebUIWithFallback(base, params.account, params.password);
    if (!loginRes.ok) return loginRes;
    token = loginRes.token;
  } else if (authMode === "live2d" && params.live2d_password !== undefined) {
    const resp = await fetch(`${base}/live2dchat/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: String(params.live2d_password || "") }),
    });
    if (resp.status === 404 || resp.status === 405) {
      return {
        ok: false,
        error: `服务端返回 HTTP ${resp.status}：远端尚未部署新版 /live2dchat 接口，请切换为「WebUI 账号 + 密码」登录`,
      };
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      return { ok: false, error: data.error || `Live2D 口令鉴权失败 (HTTP ${resp.status})` };
    }
    if (data.token) token = data.token;
    else {
      const setCookie = resp.headers.get("set-cookie") || "";
      const m = setCookie.match(/eridanus_live2d_auth=([^;]+)/);
      if (m) token = m[1];
    }
  }

  await applyAuthCookieToSession(base, authMode, token);

  const cookieName = authMode === "live2d" ? "eridanus_live2d_auth" : "auth_token";
  const probeHeaders = {};
  if (token) {
    probeHeaders["Authorization"] = `Bearer ${token}`;
    probeHeaders["X-Auth-Token"] = token;
    probeHeaders["Cookie"] = `${cookieName}=${token}`;
  }

  const cfgResp = await fetch(`${base}/live2dchat/config?desktop=1`, { headers: probeHeaders });
  if (cfgResp.status === 401 || cfgResp.status === 403) {
    return { ok: false, error: "鉴权未通过 (401/403)，请检查账号密码或 Live2D 口令" };
  }
  if (cfgResp.ok) {
    const serverCfg = await cfgResp.json().catch(() => ({}));
    return { ok: true, token, latencyMs: Date.now() - started, hasLive2dApi: true, serverConfig: serverCfg };
  }

  // 兼容尚未更新 /live2dchat 路由的旧版公网 Eridanus：降级校验 WebUI @auth 接口
  if (cfgResp.status === 404 || cfgResp.status === 405) {
    const histResp = await fetch(`${base}/api/chat/get_history?start=0&end=0`, { headers: probeHeaders });
    const histData = await histResp.json().catch(() => ({}));
    if (histResp.ok && !histData.error) {
      return {
        ok: true,
        token,
        latencyMs: Date.now() - started,
        hasLive2dApi: false,
        warning: "已登录 WebUI！远端暂未更新 /live2dchat 接口，基础聊天可用（语音合成与动作控制需更新服务端）。",
      };
    }
    return { ok: false, error: histData.error || `WebUI 鉴权校验失败 (HTTP ${histResp.status})` };
  }

  return { ok: false, error: `连接服务端失败 (HTTP ${cfgResp.status})` };
}

function createTrayIcon() {
  // 生成纯内存 16x16 PNG，避免打包依赖外部图标文件
  const w = 16;
  const h = 16;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * (w * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < w; x += 1) {
      const dx = x - 7.5;
      const dy = y - 7.5;
      const d = Math.hypot(dx, dy);
      const px = rowOff + 1 + x * 4;
      if (d <= 6.8) {
        const inner = d <= 3.6;
        raw[px] = inner ? 245 : 108;
        raw[px + 1] = inner ? 248 : 162;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      }
    }
  }
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tbuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([tbuf, data])), 0);
    return Buffer.concat([len, tbuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return nativeImage.createFromBuffer(png);
}

let runtimeConfig = loadConfig();
let mainWindow = null;
let tray = null;
let targetSize = { width: runtimeConfig.window.width, height: runtimeConfig.window.height };
let isProgrammaticResize = false;
const copilotThrottle = new ProactiveThrottle();

function buildRendererState() {
  const localModels = listLocalModels(runtimeConfig);
  const activeModel = localModels.find((m) => m.entryPath === runtimeConfig.current_model_id) || localModels[0] || null;
  return {
    ...runtimeConfig,
    current_model_id: activeModel ? activeModel.entryPath : "",
    server_url: normalizeServerUrl(runtimeConfig.server_url),
    local_models: localModels,
    active_local_model: activeModel,
  };
}

function sendMenuAction(action) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("live2d:menu-action", action);
  }
}

function createWindow() {
  const win = runtimeConfig.window;
  const work = screen.getPrimaryDisplay().workAreaSize;
  const posX = Number.isFinite(win.x) ? win.x : Math.max(0, work.width - win.width - 24);
  const posY = Number.isFinite(win.y) ? win.y : Math.max(0, work.height - win.height - 24);

  mainWindow = new BrowserWindow({
    width: win.width,
    height: win.height,
    x: posX,
    y: posY,
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: false,
    alwaysOnTop: Boolean(win.always_on_top),
    hasShadow: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      webSecurity: false,
    },
  });

  if (win.always_on_top) mainWindow.setAlwaysOnTop(true, "screen-saver");
  mainWindow.setIgnoreMouseEvents(true, { forward: true });
  mainWindow.loadFile(path.join(__dirname, "index.html"));

  if (runtimeConfig.auth_token) {
    applyAuthCookieToSession(runtimeConfig.server_url, runtimeConfig.auth_mode, runtimeConfig.auth_token);
  }

  mainWindow.on("resize", () => {
    if (!mainWindow || isProgrammaticResize) return;
    const [w, h] = mainWindow.getSize();
    if (Math.abs(w - targetSize.width) > 2 || Math.abs(h - targetSize.height) > 2) {
      mainWindow.setSize(targetSize.width, targetSize.height);
    }
  });

  mainWindow.on("moved", () => {
    if (!mainWindow) return;
    const b = mainWindow.getBounds();
    runtimeConfig.window.x = b.x;
    runtimeConfig.window.y = b.y;
    saveConfig(runtimeConfig);
  });

  const sendVisibility = (visible) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("live2d:visibility", Boolean(visible));
    }
  };
  mainWindow.on("minimize", () => sendVisibility(false));
  mainWindow.on("hide", () => sendVisibility(false));
  mainWindow.on("restore", () => sendVisibility(true));
  mainWindow.on("show", () => sendVisibility(true));

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function createTray() {
  try {
    tray = new Tray(createTrayIcon());
    tray.setToolTip("Eridanus Live2D");
    const menu = Menu.buildFromTemplate([
      {
        label: "👁 显示 / 隐藏桌宠",
        click: () => {
          if (!mainWindow) return;
          if (mainWindow.isVisible()) mainWindow.hide();
          else { mainWindow.show(); mainWindow.focus(); }
        },
      },
      { type: "separator" },
      { label: "🌐 服务器与鉴权设置", click: () => sendMenuAction({ type: "open-settings" }) },
      { label: "📦 导入 .wpk / .lpk 模型", click: () => sendMenuAction({ type: "import-wpk" }) },
      { label: "🎛 切换控制面板", click: () => sendMenuAction({ type: "toggle-controls" }) },
      { label: "🔧 显示 / 隐藏底部工具栏", click: () => sendMenuAction({ type: "toggle-toolbar" }) },
      {
        label: "📍 重置窗口到右下角",
        click: () => {
          if (!mainWindow) return;
          const wa = screen.getPrimaryDisplay().workArea;
          const x = Math.max(wa.x, wa.x + wa.width - targetSize.width - 24);
          const y = Math.max(wa.y, wa.y + wa.height - targetSize.height - 24);
          mainWindow.setBounds({ x, y, width: targetSize.width, height: targetSize.height });
          mainWindow.show();
        },
      },
      { type: "separator" },
      { label: "退出 Eridanus Live2D", click: () => app.quit() },
    ]);
    tray.setContextMenu(menu);
    tray.on("click", () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible()) mainWindow.hide();
      else { mainWindow.show(); mainWindow.focus(); }
    });
  } catch (err) {
    console.warn("[live2d] Tray 创建失败:", err.message);
  }
}

ipcMain.handle("live2d:get-config", () => buildRendererState());

ipcMain.handle("live2d:save-config", async (_event, patch) => {
  runtimeConfig = saveConfig(mergeConfig(runtimeConfig, patch || {}));
  if (runtimeConfig.auth_token) {
    await applyAuthCookieToSession(runtimeConfig.server_url, runtimeConfig.auth_mode, runtimeConfig.auth_token);
  }
  return buildRendererState();
});

ipcMain.handle("live2d:test-login", async (_event, params) => {
  try {
    const res = await authenticateAndProbe(params || {});
    if (res.ok) {
      runtimeConfig = saveConfig(
        mergeConfig(runtimeConfig, {
          server_url: normalizeServerUrl(params.server_url),
          auth_mode: params.auth_mode === "live2d" ? "live2d" : "webui",
          account: params.account ?? runtimeConfig.account,
          password: params.password ?? runtimeConfig.password,
          live2d_password: params.live2d_password ?? runtimeConfig.live2d_password,
          remember_credentials: Boolean(params.remember_credentials),
          auth_token: res.token || runtimeConfig.auth_token,
          ...(params && params.tts && typeof params.tts === "object" ? { tts: params.tts } : {}),
        })
      );
    }
    return { ...res, state: buildRendererState() };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

let silentReloginInflight = null;
ipcMain.handle("live2d:silent-relogin", async () => {
  if (silentReloginInflight) return await silentReloginInflight;
  const authMode = runtimeConfig.auth_mode === "live2d" ? "live2d" : "webui";
  const hasCreds = authMode === "live2d"
    ? Boolean(runtimeConfig.live2d_password)
    : Boolean(runtimeConfig.account && runtimeConfig.password);
  if (!hasCreds) {
    return { ok: false, noCredentials: true, error: "未保存登录凭据" };
  }
  silentReloginInflight = (async () => {
    try {
      const res = await authenticateAndProbe({
        server_url: runtimeConfig.server_url,
        auth_mode: authMode,
        account: runtimeConfig.account,
        password: runtimeConfig.password,
        live2d_password: runtimeConfig.live2d_password,
        auth_token: "",
      });
      if (res && res.ok && res.token) {
        runtimeConfig = saveConfig(mergeConfig(runtimeConfig, { auth_token: res.token }));
        await applyAuthCookieToSession(runtimeConfig.server_url, authMode, res.token);
        return { ok: true, state: buildRendererState() };
      }
      return { ok: false, error: (res && res.error) || "静默续签失败" };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    } finally {
      silentReloginInflight = null;
    }
  })();
  return await silentReloginInflight;
});

ipcMain.handle("live2d:import-wpk", async (_event, optionalPath) => {
  let filePath = optionalPath;
  if (!filePath) {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "选择 Live2DViewerEX 模型包 (.wpk / .lpk)",
      properties: ["openFile"],
      filters: [{ name: "Live2D 模型包", extensions: ["wpk", "lpk"] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    filePath = picked.filePaths[0];
  }
  try {
    const res = extractWpkOrLpk(filePath, getModelsDir());
    runtimeConfig = saveConfig({ ...runtimeConfig, current_model_id: res.entryPath });
    return { ok: true, ...res, state: buildRendererState() };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle("live2d:import-folder", async () => {
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: "选择已解压的 Live2D 模型文件夹（含 .model3.json）",
    properties: ["openDirectory"],
  });
  if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
  const dirPath = picked.filePaths[0];
  const entries = findModelEntriesIn(dirPath);
  if (!entries.length) {
    return { ok: false, error: "所选文件夹内未找到 .model3.json" };
  }
  const dirs = new Set(runtimeConfig.custom_model_dirs || []);
  dirs.add(dirPath);
  runtimeConfig = saveConfig({
    ...runtimeConfig,
    custom_model_dirs: Array.from(dirs),
    current_model_id: entries[0],
  });
  return { ok: true, entryPath: entries[0], state: buildRendererState() };
});

ipcMain.handle("live2d:set-local-model", (_event, entryPath) => {
  runtimeConfig = saveConfig({ ...runtimeConfig, current_model_id: String(entryPath || "") });
  return buildRendererState();
});

ipcMain.handle("live2d:copilot-capture", async () => captureDesktopScreen());

ipcMain.handle("live2d:copilot-check", async (_event, intervalSec) => {
  return copilotThrottle.check(intervalSec || runtimeConfig.interaction.copilot_interval_sec || 45);
});

ipcMain.on("live2d:move-by", (_event, dx, dy) => {
  if (!mainWindow) return;
  const b = mainWindow.getBounds();
  mainWindow.setBounds({
    x: Math.round(b.x + dx),
    y: Math.round(b.y + dy),
    width: targetSize.width,
    height: targetSize.height,
  });
});

ipcMain.on("live2d:resize-window", (_event, reqW, reqH) => {
  if (!mainWindow) return;
  const b = mainWindow.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const newW = Math.min(wa.width, Math.max(520, Math.round(reqW || targetSize.width)));
  const newH = Math.min(wa.height, Math.max(680, Math.round(reqH || targetSize.height)));
  if (Math.abs(newW - targetSize.width) <= 12 && Math.abs(newH - targetSize.height) <= 12) return;

  const centerX = b.x + b.width / 2;
  const bottom = b.y + b.height;
  const newX = Math.max(wa.x, Math.min(wa.x + wa.width - newW, Math.round(centerX - newW / 2)));
  const newY = Math.max(wa.y, Math.min(wa.y + wa.height - newH, bottom - newH));
  targetSize = { width: newW, height: newH };
  isProgrammaticResize = true;
  try {
    mainWindow.setBounds({ x: newX, y: newY, width: newW, height: newH });
  } finally {
    setTimeout(() => { isProgrammaticResize = false; }, 120);
  }
});

ipcMain.on("live2d:set-ignore", (_event, ignore) => {
  if (!mainWindow) return;
  mainWindow.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
});

ipcMain.on("live2d:hide", () => {
  if (mainWindow) mainWindow.hide();
});

ipcMain.on("live2d:quit", () => app.quit());

ipcMain.handle("live2d:save-bytes", async (_event, name, bytes) => {
  try {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      defaultPath: name || "download",
    });
    if (canceled || !filePath) return { ok: false };
    fs.writeFileSync(filePath, Buffer.from(bytes));
    return { ok: true, path: filePath };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.on("live2d:context-menu", (_event, menuState) => {
  if (!mainWindow) return;
  const st = menuState || {};
  const models = Array.isArray(st.models) ? st.models : [];
  const exprs = Array.isArray(st.expressions) ? st.expressions : [];
  const motions = Array.isArray(st.motions) ? st.motions : [];

  const template = [
    { label: "🌐 连接与鉴权设置", click: () => sendMenuAction({ type: "open-settings" }) },
    { label: "📦 导入 .wpk / .lpk 模型", click: () => sendMenuAction({ type: "import-wpk" }) },
    { type: "separator" },
    { label: st.gaze ? "✓ 视线跟随（开启）" : "视线跟随（关闭）", click: () => sendMenuAction({ type: "toggle-gaze" }) },
    { label: st.muted ? "静音中（点击恢复语音）" : "✓ 语音播放（开启）", click: () => sendMenuAction({ type: "toggle-mute" }) },
    {
      label: st.suppressMedia ? "✓ 屏蔽原模型语音/台词" : "屏蔽原模型语音/台词（已关闭）",
      click: () => sendMenuAction({ type: "toggle-suppress-media" }),
    },
    {
      label: st.chatMode === "group" ? "对话模式：群聊（点击切回私聊）" : "✓ 对话模式：私聊（共享QQ私聊）",
      click: () => sendMenuAction({ type: "toggle-chat-mode" }),
    },
    {
      label: st.copilotChat ? "✓ 屏幕副驾驶（聊天看屏幕）" : "屏幕副驾驶（已关闭）",
      click: () => sendMenuAction({ type: "toggle-copilot-chat" }),
    },
    {
      label: st.copilotProactive ? "✓ 主动观察屏幕" : "主动观察屏幕（已关闭）",
      click: () => sendMenuAction({ type: "toggle-copilot-proactive" }),
    },
    { label: "👀 立即看一眼屏幕", click: () => sendMenuAction({ type: "copilot-observe-now" }) },
    { label: st.toolbarHidden ? "🔧 显示底部工具栏" : "🔧 隐藏底部工具栏", click: () => sendMenuAction({ type: "toggle-toolbar" }) },
    { label: "🎛 切换控制面板", click: () => sendMenuAction({ type: "toggle-controls" }) },
    { type: "separator" },
  ];

  if (exprs.length) {
    template.push({
      label: "表情切换",
      submenu: [
        { label: "恢复默认", click: () => sendMenuAction({ type: "expression", name: "" }) },
        { type: "separator" },
        ...exprs.map((name) => ({
          label: (st.stickyExpr === name ? "✓ " : "") + name,
          click: () => sendMenuAction({ type: "expression", name }),
        })),
      ],
    });
  }

  if (motions.length) {
    template.push({
      label: "动作触发",
      submenu: motions.map((group) => ({ label: group, click: () => sendMenuAction({ type: "motion", group }) })),
    });
  }

  if (models.length) {
    template.push({
      label: "切换模型",
      submenu: models.map((m) => ({
        label: (st.currentModel === m.name ? "✓ " : "") + m.name,
        click: () => sendMenuAction({ type: "switch-model", target: m.id, source: m.source }),
      })),
    });
  }

  template.push(
    { type: "separator" },
    { label: "重置姿态", click: () => sendMenuAction({ type: "reset-pose" }) },
    { label: "最小化隐藏到托盘", click: () => { if (mainWindow) mainWindow.hide(); } },
    { label: "关闭桌宠", click: () => app.quit() }
  );

  Menu.buildFromTemplate(template).popup({ window: mainWindow });
});

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  createWindow();
  createTray();
});

app.on("window-all-closed", () => {
  app.quit();
});
