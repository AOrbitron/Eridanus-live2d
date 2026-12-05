// Eridanus Live2D 独立桌宠渲染引擎
// 支持：公网/内网 :5007 鉴权接入、100% 服务端 TTS 自动播放、图文气泡、跨设备文件下载、
//       客户端本地屏幕副驾驶、纯前端 Cubism 4 模型互动、无缝 Idle 循环、像素级穿透。
/* global PIXI */

const canvas = document.getElementById("live2d-canvas");
const bubbleEl = document.getElementById("bubble");
const statusEl = document.getElementById("status");
const HOST = window.desktop || {};
const DRAG_THRESHOLD_PX = 5;

const state = {
  config: null,
  app: null,
  model: null,
  modelUrl: "",
  scale: 0.22,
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
  muted: false,
  volume: 1.0,
  toolbarHidden: false,
  currentMouthValue: 0,
  lipSyncIds: ["ParamMouthOpenY"],
  internalModel: null,
  lipSyncHook: null,
  motionManager: null,
  motionStartHook: null,
  motionFinishHook: null,
  currentMotionGroup: "",
  pointerDown: false,
  dragging: false,
  downPos: { clientX: 0, clientY: 0, screenX: 0, screenY: 0 },
  lastPointer: { screenX: null, screenY: null },
  pendingMove: { dx: 0, dy: 0, scheduled: false },
  lastSize: { w: 0, h: 0 },
  lastEmotion: null,
  stickyExpr: "",
  expressionResetTimer: 0,
  bubbleTimer: 0,
  bubbleSide: "",
  bubbleBurstAt: 0,
  bubbleBurstLines: [],
  bubbleBurstImages: [],
  lastBubbleMaxW: 0,
  lastBubblePosKey: "",
  audioContext: null,
  gainNode: null,
  audioQueue: [],
  audioPlaying: false,
  activeSource: null,
  activeStreamSources: new Set(),
  modelMeta: { expressions: [], motions: {}, hitAreas: [], keyTriggers: [] },
  motionCursor: {},
  copilotTimer: 0,
  webuiWs: null,
  wsManualClose: false,
  history: [],
  ignoringMouse: true,
};

function setStatus(text) {
  statusEl.textContent = text || "";
  statusEl.style.display = text ? "block" : "none";
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function smooth(prev, next, factor) {
  return prev + (next - prev) * factor;
}

function serverBase() {
  const raw = String((state.config && state.config.server_url) || "http://127.0.0.1:5007").trim();
  return raw.replace(/\/+$/, "");
}

function apiUrl(reqPath) {
  return serverBase() + reqPath;
}

function appendAuthQuery(url) {
  const tok = state.config && state.config.auth_token;
  if (!tok) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}auth_token=${encodeURIComponent(tok)}`;
}

function fetchOpts(extra) {
  const opts = { credentials: "include", ...(extra || {}) };
  const tok = state.config && state.config.auth_token;
  if (tok) {
    opts.headers = {
      ...(opts.headers || {}),
      Authorization: `Bearer ${tok}`,
      "X-Auth-Token": tok,
    };
  }
  return opts;
}

function toFileUrl(value) {
  if (!value) return value;
  if (value.startsWith("base64://")) return "data:image/png;base64," + value.slice("base64://".length);
  if (/^https?:\/\//i.test(value) || value.startsWith("data:") || value.startsWith("file://")) return value;
  let p = value.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(p)) p = "/" + p;
  if (!p.startsWith("/")) p = "/" + p;
  return "file://" + encodeURI(p);
}

function resolveRelativeToModel(relPath) {
  if (!relPath) return "";
  if (/^(https?:|file:|data:)/i.test(relPath)) return relPath;
  const base = state.modelUrl || "";
  if (!base) return relPath;
  const qIdx = base.indexOf("?");
  const cleanBase = qIdx >= 0 ? base.slice(0, qIdx) : base;
  const idx = cleanBase.lastIndexOf("/");
  const dir = idx >= 0 ? cleanBase.slice(0, idx + 1) : "";
  return dir + relPath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

const _imageFallbackMap = new Map();
const _bubbleBlobUrls = [];
const _historyBlobUrls = [];

function mediaUrl(fileOrUrl, name) {
  const raw = String(fileOrUrl || "").trim();
  if (!raw) return raw;
  if (/^https?:\/\//i.test(raw) || raw.startsWith("data:") || raw.startsWith("blob:")) return raw;
  if (raw.startsWith("base64://")) return "data:image/png;base64," + raw.slice("base64://".length).replace(/\s+/g, "");
  if (raw.startsWith("/api/")) return appendAuthQuery(apiUrl(raw));
  // 任何服务端文件（包括 JM 预览图、表情包、ASMR 等）均通过远程 /api/chat/file 跨设备读取；
  // 统一把 Windows 盘符路径规范成 file:///X:/... 三斜杠形式，避免后端 urlsplit 丢失盘符。
  let normalized = raw.replace(/\\/g, "/");
  if (normalized.startsWith("file://")) {
    let rest = normalized.slice(7);
    if (/^[A-Za-z]:\//.test(rest)) rest = "/" + rest;
    else if (!rest.startsWith("/")) rest = "/" + rest;
    normalized = "file://" + rest;
  } else {
    if (/^[A-Za-z]:\//.test(normalized)) normalized = "/" + normalized;
    normalized = (normalized.startsWith("/") ? "file://" : "file:///") + normalized;
  }
  let q = "path=" + encodeURIComponent(normalized);
  if (name) q += "&name=" + encodeURIComponent(name);
  return appendAuthQuery(apiUrl("/api/chat/file?" + q));
}

function attachImageWithFallback(img, primaryUrl, onLoad, blobRegistry) {
  const tryOrder = [primaryUrl];
  const fb = _imageFallbackMap.get(primaryUrl);
  if (fb && fb !== primaryUrl) tryOrder.push(fb);

  const isExternal = (u) => /^https?:\/\//i.test(u) && !u.startsWith(serverBase());
  let idx = 0;
  let fetchedCurrent = false;

  const setImgSrc = (url) => {
    fetchedCurrent = false;
    img.referrerPolicy = isExternal(url) ? "no-referrer" : "";
    img.src = url;
  };

  if (typeof onLoad === "function") img.addEventListener("load", onLoad);
  img.addEventListener("error", async () => {
    const cur = tryOrder[idx];
    if (!cur) return;
    if (!fetchedCurrent && /^https?:\/\//i.test(cur)) {
      fetchedCurrent = true;
      try {
        const resp = await fetch(cur, cur.startsWith(serverBase()) ? fetchOpts() : {});
        if (resp.ok) {
          const blob = await resp.blob();
          const ctype = String(blob.type || "").toLowerCase();
          if (blob.size > 0 && (!ctype || ctype.startsWith("image/") || ctype === "application/octet-stream")) {
            const objUrl = URL.createObjectURL(blob);
            if (Array.isArray(blobRegistry)) blobRegistry.push(objUrl);
            img.src = objUrl;
            return;
          }
        }
      } catch (e) { /* try fallback candidate */ }
    }
    if (idx + 1 < tryOrder.length) {
      idx += 1;
      setImgSrc(tryOrder[idx]);
    }
  });
  setImgSrc(primaryUrl);
}

// ---------- 模型加载与元数据提取 ----------

async function loadModel(url) {
  if (!url) {
    setStatus("尚未加载模型：点击右上角⚙导入 .wpk/.lpk 或连接服务端");
    return;
  }
  setStatus("正在加载模型…");
  disposeModel();
  state.modelUrl = url;
  state.motionCursor = {};

  const model = await PIXI.live2d.Live2DModel.from(url, {
    autoInteract: false,
    autoUpdate: false,
  });

  state.model = model;
  model.anchor.set(0.5, 0.5);
  state.app.stage.addChild(model);
  layoutModel();
  syncDesktopWindowSizeToModel();

  await extractModelMetadata(model, url);
  installLipSyncHook(model);
  installSeamlessIdleHook(model);
  bindModelInteractions(model);
  startIdleIfAvailable();
  refreshControlsUI();
  setStatus("");
}

async function extractModelMetadata(model, url) {
  const mm = model && model.internalModel && model.internalModel.motionManager;
  const defs = (mm && mm.definitions) || {};
  const motionGroups = {};
  for (const [grp, items] of Object.entries(defs)) {
    if (Array.isArray(items) && items.length) motionGroups[grp] = items;
  }

  let exprNames = [];
  const em = mm && mm.expressionManager;
  if (em && Array.isArray(em.definitions)) {
    exprNames = em.definitions.map((d) => d && (d.Name || d.name)).filter(Boolean);
  }

  let hitAreas = [];
  let keyTriggers = [];
  let hiddenParts = [];
  try {
    const resp = await fetch(url, fetchOpts());
    if (resp.ok) {
      const mjson = await resp.json();
      if (Array.isArray(mjson.HitAreas)) hitAreas = mjson.HitAreas;
      if (Array.isArray(mjson.HiddenParts)) hiddenParts = mjson.HiddenParts.filter(Boolean);
      const fr = mjson.FileReferences || {};
      if (Array.isArray(fr.Motions)) {
        // ignore non-map
      } else if (fr.Motions && typeof fr.Motions === "object") {
        for (const [g, list] of Object.entries(fr.Motions)) {
          if (Array.isArray(list) && list.length) motionGroups[g] = list;
        }
      }
      if (Array.isArray(fr.Expressions) && !exprNames.length) {
        exprNames = fr.Expressions.map((e) => e && e.Name).filter(Boolean);
      }
      if (Array.isArray(mjson.Groups)) {
        const lipGrp = mjson.Groups.find((g) => g && g.Name === "LipSync" && Array.isArray(g.Ids) && g.Ids.length);
        if (lipGrp) state.lipSyncIds = lipGrp.Ids;
      }
      const kt = mjson.Controllers && mjson.Controllers.KeyTrigger;
      if (kt && kt.Enabled !== false && Array.isArray(kt.Items)) keyTriggers = kt.Items;
    }
  } catch (e) { /* ignore metadata fetch error */ }

  state.modelMeta = { expressions: exprNames, motions: motionGroups, hitAreas, keyTriggers, hiddenParts };
}

function getIdleGroupName(mm) {
  if (mm && mm.groups && mm.groups.idle) return mm.groups.idle;
  const motions = state.modelMeta.motions || {};
  if (Array.isArray(motions.Idle) && motions.Idle.length) return "Idle";
  if (Array.isArray(motions.idle) && motions.idle.length) return "idle";
  return "Idle";
}

function startIdleIfAvailable() {
  if (!state.model || !state.interaction.auto_idle) return;
  const mm = state.model.internalModel && state.model.internalModel.motionManager;
  const idleGroup = getIdleGroupName(mm);
  const motions = state.modelMeta.motions || {};
  if (Array.isArray(motions[idleGroup]) && motions[idleGroup].length) {
    try {
      const idlePriority = (PIXI.live2d.MotionPriority && PIXI.live2d.MotionPriority.IDLE) || 1;
      state.model.motion(idleGroup, 0, idlePriority);
    } catch (e) { /* ignore */ }
  }
}

function layoutModel() {
  if (!state.model || !state.app) return;
  state.model.scale.set(state.scale);
  const sw = state.app.screen.width;
  const sh = state.app.screen.height;
  state.model.position.set(sw / 2, Math.max(40, (sh - 44) / 2));
}

let _resizeWindowTimer = 0;
function syncDesktopWindowSizeToModel(immediate) {
  if (!state.model || typeof HOST.resizeWindow !== "function") return;
  const im = state.model.internalModel;
  const natW = (im && im.width) || 1800;
  const natH = (im && im.height) || 2600;
  const needW = Math.max(520, Math.round(natW * state.scale + 90));
  const needH = Math.max(680, Math.round(natH * state.scale + 110));
  if (_resizeWindowTimer) window.clearTimeout(_resizeWindowTimer);
  if (immediate) {
    HOST.resizeWindow(needW, needH);
    return;
  }
  // 滚轮缩放期间绝不触发 OS setBounds，停稳 260ms 后按需调整窗口尺寸，彻底消除界面抖动
  _resizeWindowTimer = window.setTimeout(() => {
    HOST.resizeWindow(needW, needH);
  }, 260);
}

function resizeApp() {
  if (!state.app) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w === state.lastSize.w && h === state.lastSize.h) return;
  state.lastSize = { w, h };
  state.app.renderer.resize(w, h);
  layoutModel();
}

function disposeModel() {
  detachLipSyncHook();
  detachMotionResetHook();
  if (state.model) {
    try {
      state.app.stage.removeChild(state.model);
      state.model.destroy({ children: true, texture: true, baseTexture: true });
    } catch (err) { /* ignore */ }
  }
  state.model = null;
  try {
    if (PIXI && PIXI.utils && typeof PIXI.utils.clearTextureCache === "function") {
      PIXI.utils.clearTextureCache();
    }
  } catch (e) { /* ignore */ }
}

// ---------- 口型与无缝 Idle 循环 ----------

function installLipSyncHook(model) {
  detachLipSyncHook();
  const im = model && model.internalModel;
  if (!im || typeof im.on !== "function") return;
  const hook = () => {
    const core = im.coreModel;
    if (!core) return;
    if (Array.isArray(state.modelMeta.hiddenParts) && typeof core.setPartOpacityById === "function") {
      for (const pid of state.modelMeta.hiddenParts) {
        try { core.setPartOpacityById(pid, 0); } catch (e) { /* ignore */ }
      }
    }
    if (typeof core.setParameterValueById !== "function") return;
    if (!state.audioPlaying && state.currentMouthValue <= 0.005) return;
    const ids = state.lipSyncIds && state.lipSyncIds.length ? state.lipSyncIds : ["ParamMouthOpenY"];
    for (const id of ids) {
      try { core.setParameterValueById(id, state.currentMouthValue); } catch (e) { /* ignore */ }
    }
  };
  im.on("beforeModelUpdate", hook);
  state.internalModel = im;
  state.lipSyncHook = hook;
}

function detachLipSyncHook() {
  if (state.internalModel && state.lipSyncHook && typeof state.internalModel.off === "function") {
    state.internalModel.off("beforeModelUpdate", state.lipSyncHook);
  }
  state.internalModel = null;
  state.lipSyncHook = null;
}

function installSeamlessIdleHook(model) {
  detachMotionResetHook();
  const mm = model && model.internalModel && model.internalModel.motionManager;
  if (!mm || typeof mm.on !== "function") return;

  const idleName = getIdleGroupName(mm).toLowerCase();
  if (typeof mm.startRandomMotion === "function") {
    const origStartRandom = mm.startRandomMotion.bind(mm);
    mm.startRandomMotion = (group, priority) => {
      if (state.interaction.auto_idle && String(group || "").toLowerCase() === idleName) {
        const cur = mm.queueManager && mm.queueManager._motions && mm.queueManager._motions[0];
        if (cur && !cur._finished) return Promise.resolve(false);
        return mm.startMotion(group, 0, priority);
      }
      return origStartRandom(group, priority);
    };
  }

  state.motionStartHook = (group) => {
    state.currentMotionGroup = String(group || "");
    const gLower = state.currentMotionGroup.toLowerCase();
    const cur = mm.queueManager && mm.queueManager._motions && mm.queueManager._motions[0];
    const mot = cur && cur._motion;
    if (mot && typeof mot.setIsLoop === "function") {
      if (gLower === idleName && state.interaction.auto_idle) {
        mot.setIsLoop(true);
        if (typeof mot.setIsLoopFadeIn === "function") mot.setIsLoopFadeIn(false);
      } else {
        mot.setIsLoop(false);
      }
    }
  };

  state.motionFinishHook = () => {
    if (!state.stickyExpr) applyExpression("");
    if (state.currentMotionGroup.toLowerCase() !== idleName) startIdleIfAvailable();
  };

  mm.on("motionStart", state.motionStartHook);
  mm.on("motionFinish", state.motionFinishHook);
  state.motionManager = mm;
}

function detachMotionResetHook() {
  if (state.motionManager && typeof state.motionManager.off === "function") {
    if (state.motionStartHook) state.motionManager.off("motionStart", state.motionStartHook);
    if (state.motionFinishHook) state.motionManager.off("motionFinish", state.motionFinishHook);
  }
  state.motionManager = null;
  state.motionStartHook = null;
  state.motionFinishHook = null;
}

function resetModelPose() {
  const core = state.model && state.model.internalModel && state.model.internalModel.coreModel;
  if (!core || typeof core.getParameterCount !== "function") return;
  try {
    const n = core.getParameterCount();
    for (let i = 0; i < n; i += 1) {
      try { core.setParameterValueByIndex(i, core.getParameterDefaultValue(i)); } catch (e) { /* ignore */ }
    }
    if (typeof core.saveParameters === "function") core.saveParameters();
  } catch (e) { /* ignore */ }
}

// ---------- 音频与 100% TTS 自动播放 ----------

function ensureAudioContext() {
  if (!state.audioContext) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) state.audioContext = new AudioCtx();
  }
  if (state.audioContext && state.audioContext.state === "suspended") {
    state.audioContext.resume().catch(() => {});
  }
  if (state.audioContext && !state.gainNode) {
    state.gainNode = state.audioContext.createGain();
    state.gainNode.gain.value = state.muted ? 0 : clamp(Number(state.volume), 0, 1);
    state.gainNode.connect(state.audioContext.destination);
  }
  return state.audioContext;
}

function applyAudioVolume(vol01, persist) {
  const v = clamp(Number.isFinite(Number(vol01)) ? Number(vol01) : 1.0, 0, 1);
  state.volume = Math.round(v * 100) / 100;
  if (state.gainNode && state.audioContext) {
    try {
      state.gainNode.gain.setTargetAtTime(state.muted ? 0 : state.volume, state.audioContext.currentTime, 0.015);
    } catch (e) {
      state.gainNode.gain.value = state.muted ? 0 : state.volume;
    }
  }
  const slider = document.getElementById("volume-slider");
  const label = document.getElementById("volume-label");
  const pct = Math.round(state.volume * 100);
  if (slider && String(slider.value) !== String(pct)) slider.value = String(pct);
  if (label) label.textContent = `音量 ${pct}%`;
  if (persist && state.config) {
    savePrefs({ tts: { ...(state.config.tts || {}), volume: state.volume } });
  }
}

let _ttsGen = 0;
let _ttsOrderChain = Promise.resolve();

function stopCurrentAudio() {
  _ttsGen += 1;
  state.audioQueue = [];
  if (state.activeSource) {
    try { state.activeSource.stop(); } catch (e) { /* ignore */ }
    state.activeSource = null;
  }
  if (state.activeStreamSources && state.activeStreamSources.size) {
    for (const s of state.activeStreamSources) {
      try { s.stop(); } catch (e) { /* ignore */ }
    }
    state.activeStreamSources.clear();
  }
  state.currentMouthValue = 0;
}

function playAudioBuffer(arrayBuf, interrupt) {
  if (!arrayBuf || state.muted) return;
  if (interrupt) stopCurrentAudio();
  state.audioQueue.push(arrayBuf);
  drainAudioQueue();
}

async function drainAudioQueue() {
  if (state.audioPlaying) return;
  state.audioPlaying = true;
  try {
    while (state.audioQueue.length) {
      await playOneBuffer(state.audioQueue.shift());
    }
  } finally {
    state.audioPlaying = false;
  }
}

async function playOneBuffer(arrayBuf) {
  if (!arrayBuf || state.muted) return;
  let ctx;
  try {
    ctx = ensureAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended") await ctx.resume();
  } catch (err) {
    console.error("[live2d] 音频上下文初始化失败:", err);
    return;
  }

  let audioBuf;
  try {
    audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
  } catch (err) {
    console.error("[live2d] 音频解码失败:", err);
    return;
  }

  if (bubbleEl.classList.contains("visible") && Number.isFinite(audioBuf.duration)) {
    _extendBubbleTimeout(Math.round(audioBuf.duration * 1000) + 2200);
  }

  await new Promise((resolve) => {
    const source = ctx.createBufferSource();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    source.buffer = audioBuf;
    source.connect(analyser);
    if (state.gainNode) {
      state.gainNode.gain.value = state.muted ? 0 : clamp(Number(state.volume), 0, 1);
      analyser.connect(state.gainNode);
    } else {
      analyser.connect(ctx.destination);
    }
    state.activeSource = source;

    const data = new Uint8Array(analyser.frequencyBinCount);
    let raf = 0;
    const tick = () => {
      analyser.getByteFrequencyData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) sum += data[i];
      const avg = sum / data.length / 255;
      state.currentMouthValue = smooth(state.currentMouthValue, clamp(avg * 1.9, 0, 1), 0.5);
      raf = window.requestAnimationFrame(tick);
    };

    source.onended = () => {
      window.cancelAnimationFrame(raf);
      if (state.activeSource === source) state.activeSource = null;
      state.currentMouthValue = 0;
      resolve();
    };

    try {
      source.start(0);
      tick();
    } catch (err) {
      resolve();
    }
  });
}

async function playAudio(src, interrupt) {
  if (!src || state.muted) return;
  try {
    const resp = await fetch(src, fetchOpts());
    if (!resp.ok) return;
    await playAudioBuffer(await resp.arrayBuffer(), interrupt);
  } catch (e) { /* ignore */ }
}

function stripParenthetical(text) {
  return String(text || "")
    .replace(/（[^）]*）/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/【[^】]*】/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function pcm16ToFloat32(bytes) {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

async function playPcmStream(resp, sampleRate, channels, gen) {
  if (!resp || !resp.body || state.muted || gen !== _ttsGen) return;
  let ctx;
  try {
    ctx = ensureAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended") await ctx.resume();
  } catch (err) {
    console.error("[live2d] 流式音频上下文初始化失败:", err);
    return;
  }

  const sr = clamp(Number(sampleRate) || 24000, 8000, 96000);
  const ch = clamp(Number(channels) || 1, 1, 2);
  const bytesPerFrame = 2 * ch;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  if (state.gainNode) {
    state.gainNode.gain.value = state.muted ? 0 : clamp(Number(state.volume), 0, 1);
    analyser.connect(state.gainNode);
  } else {
    analyser.connect(ctx.destination);
  }

  const data = new Uint8Array(analyser.frequencyBinCount);
  let raf = 0;
  let rafStarted = false;
  const startLipTick = () => {
    if (rafStarted) return;
    rafStarted = true;
    const tick = () => {
      if (gen !== _ttsGen || state.muted) {
        state.currentMouthValue = 0;
        return;
      }
      analyser.getByteFrequencyData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) sum += data[i];
      const avg = sum / data.length / 255;
      state.currentMouthValue = smooth(state.currentMouthValue, clamp(avg * 1.9, 0, 1), 0.5);
      raf = window.requestAnimationFrame(tick);
    };
    tick();
  };

  const reader = resp.body.getReader();
  let leftover = new Uint8Array(0);
  let nextPlayTime = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (gen !== _ttsGen || state.muted) {
        try { await reader.cancel(); } catch (e) { /* ignore */ }
        return;
      }
      if (!value || !value.byteLength) continue;

      let merged;
      if (leftover.byteLength) {
        merged = new Uint8Array(leftover.byteLength + value.byteLength);
        merged.set(leftover, 0);
        merged.set(value, leftover.byteLength);
      } else {
        merged = value;
      }

      const alignedLen = merged.byteLength - (merged.byteLength % bytesPerFrame);
      leftover = merged.slice(alignedLen);
      if (alignedLen < bytesPerFrame) continue;

      const pcmChunk = merged.subarray(0, alignedLen);
      const floats = pcm16ToFloat32(pcmChunk);
      const frames = Math.floor(floats.length / ch);
      if (frames <= 0) continue;

      const audioBuf = ctx.createBuffer(ch, frames, sr);
      if (ch === 1) {
        audioBuf.getChannelData(0).set(floats);
      } else {
        for (let c = 0; c < ch; c += 1) {
          const dst = audioBuf.getChannelData(c);
          for (let i = 0; i < frames; i += 1) dst[i] = floats[i * ch + c];
        }
      }

      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(analyser);
      const startAt = Math.max(ctx.currentTime + 0.06, nextPlayTime);
      nextPlayTime = startAt + audioBuf.duration;
      state.activeStreamSources.add(src);
      src.onended = () => {
        state.activeStreamSources.delete(src);
      };
      src.start(startAt);
      startLipTick();

      if (bubbleEl.classList.contains("visible")) {
        const remainMs = Math.max(0, Math.round((nextPlayTime - ctx.currentTime) * 1000)) + 2400;
        _extendBubbleTimeout(remainMs);
      }
    }

    if (nextPlayTime > ctx.currentTime && gen === _ttsGen && !state.muted) {
      await new Promise((resolve) => {
        const check = () => {
          if (gen !== _ttsGen || state.muted || ctx.currentTime >= nextPlayTime - 0.01) {
            resolve();
            return;
          }
          window.setTimeout(check, 40);
        };
        check();
      });
    }
  } finally {
    if (raf) window.cancelAnimationFrame(raf);
    try { analyser.disconnect(); } catch (e) { /* ignore */ }
    state.currentMouthValue = 0;
  }
}

async function playTTSResponse(resp, gen) {
  if (!resp || state.muted || gen !== _ttsGen) return;
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  const fmt = (resp.headers.get("x-audio-format") || "").toLowerCase();
  if (resp.body && (ct.includes("audio/pcm") || fmt === "pcm_s16le")) {
    const sr = Number(resp.headers.get("x-audio-sample-rate")) || 24000;
    const ch = Number(resp.headers.get("x-audio-channels")) || 1;
    await playPcmStream(resp, sr, ch, gen);
    return;
  }
  const buf = await resp.arrayBuffer();
  if (buf && gen === _ttsGen && !state.muted) {
    await playOneBuffer(buf);
  }
}

async function requestTTSStream(text) {
  if (state.muted) return null;
  const cfg = (state.config && state.config.tts) || {};
  if (cfg.enable === false) return null;
  const t = String(text || "").trim();
  if (!t) return null;

  let directUrl = String(cfg.direct_url || "").trim().replace(/\/+$/, "");
  if (directUrl && !/^https?:\/\//i.test(directUrl)) directUrl = "http://" + directUrl;
  const t0 = performance.now();
  if (directUrl) {
    const headers = { "Content-Type": "application/json" };
    const apiKey = String(cfg.api_key || "").trim();
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const spk = String(cfg.speaker || "达妮娅").trim() || "达妮娅";
    const resp = await fetch(`${directUrl}/v1/audio/speech`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "breeze-tts-2",
        input: t,
        speaker: spk,
        voice: spk,
        response_format: "pcm",
        stream: true,
      }),
    });
    if (!resp.ok) {
      let errMsg = "HTTP " + resp.status;
      try {
        const j = await resp.json();
        if (j && (j.detail || (j.error && j.error.message))) errMsg = j.detail || j.error.message;
      } catch (e) { /* ignore */ }
      throw new Error(`BreezeTTS 直连失败: ${errMsg}`);
    }
    console.info(`[live2d] TTS 流式直连响应头: ${Math.round(performance.now() - t0)}ms (${directUrl})`);
    return resp;
  }

  let resp = await fetch(
    apiUrl("/live2dchat/tts/stream"),
    fetchOpts({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: t, speaker: cfg.speaker || "" }),
    })
  );
  if (resp.status === 404 || resp.status === 405) {
    resp = await fetch(
      apiUrl("/live2dchat/tts"),
      fetchOpts({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: t, speaker: cfg.speaker || "" }),
      })
    );
  }
  if (!resp.ok) {
    if (resp.status === 404 || resp.status === 405) return null;
    let errMsg = "HTTP " + resp.status;
    try {
      const j = await resp.json();
      if (j && j.error) errMsg = j.error;
    } catch (e) { /* ignore */ }
    throw new Error(errMsg);
  }
  return resp;
}

// ---------- 气泡（侧边锚定防乱飘 + 同轮多句合并 + 避让面部） ----------

function _revokeBubbleBlobs() {
  while (_bubbleBlobUrls.length) {
    try { URL.revokeObjectURL(_bubbleBlobUrls.pop()); } catch (e) { /* ignore */ }
  }
}

function clearBubbleBurst() {
  state.bubbleBurstAt = 0;
  state.bubbleBurstLines = [];
  state.bubbleBurstImages = [];
}

function _extendBubbleTimeout(durationMs) {
  if (state.bubbleTimer) window.clearTimeout(state.bubbleTimer);
  state.bubbleTimer = window.setTimeout(() => {
    bubbleEl.classList.remove("visible");
    clearBubbleBurst();
  }, durationMs);
}

function _showBubbleEl(durationMs) {
  bubbleEl.classList.add("visible");
  state.lastBubblePosKey = "";
  positionBubble();
  _extendBubbleTimeout(durationMs);
}

function rectIntersectionArea(a, b) {
  if (!a || !b) return 0;
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  return Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
}

function getHeadViewportRect(model, modelBounds) {
  try {
    const im = model && model.internalModel;
    const core = im && im.coreModel;
    if (im && core && im.localTransform && model.transform && model.transform.worldTransform) {
      let idx = -1;
      for (const id of ["face", "lian", "H_qianfa1", "toufa5", "DREFTouchBoxHead"]) {
        const cand = typeof core.getDrawableIndex === "function" ? core.getDrawableIndex(id) : -1;
        if (cand >= 0) { idx = cand; break; }
      }
      if (idx >= 0 && typeof im.getDrawableBounds === "function") {
        const db = im.getDrawableBounds(idx);
        const p1 = new PIXI.Point(db.x, db.y);
        const p2 = new PIXI.Point(db.x + db.width, db.y + db.height);
        im.localTransform.apply(p1, p1);
        model.transform.worldTransform.apply(p1, p1);
        im.localTransform.apply(p2, p2);
        model.transform.worldTransform.apply(p2, p2);
        const minX = Math.min(p1.x, p2.x);
        const minY = Math.min(p1.y, p2.y);
        const w = Math.max(24, Math.abs(p2.x - p1.x));
        const h = Math.max(24, Math.abs(p2.y - p1.y));
        return { x: minX - 4, y: minY - 4, width: w + 8, height: h + 10 };
      }
    }
  } catch (e) { /* fallback below */ }
  return {
    x: modelBounds.x + modelBounds.width * 0.34,
    y: modelBounds.y,
    width: modelBounds.width * 0.32,
    height: modelBounds.height * 0.24,
  };
}

const BUBBLE_SIDE_GAP = 34;
const BUBBLE_SIDE_MIN_SPACE = 90;

function chooseBubbleSide({ headRect, vw, prevSide, screenCenterRatio = 0.5 }) {
  const pad = 8;
  const gap = BUBBLE_SIDE_GAP;
  const rightSpace = Math.max(0, (vw - pad) - (headRect.x + headRect.width + gap));
  const leftSpace = Math.max(0, (headRect.x - gap) - pad);

  if (prevSide === "right" || prevSide === "left") {
    const curSpace = prevSide === "right" ? rightSpace : leftSpace;
    const altSpace = prevSide === "right" ? leftSpace : rightSpace;
    // 强滞回保护：只要当前侧还能舒适排版 (>= BUBBLE_SIDE_MIN_SPACE)，或另一侧并不明显更宽，绝不左右乱跳
    if (curSpace >= BUBBLE_SIDE_MIN_SPACE || altSpace < curSpace + 48) {
      return { side: prevSide, space: curSpace };
    }
    const nextSide = prevSide === "right" ? "left" : "right";
    return { side: nextSide, space: altSpace };
  }

  let side;
  if (screenCenterRatio > 0.58 && leftSpace >= BUBBLE_SIDE_MIN_SPACE + 10) side = "left";
  else if (screenCenterRatio < 0.42 && rightSpace >= BUBBLE_SIDE_MIN_SPACE + 10) side = "right";
  else side = leftSpace > rightSpace + 24 ? "left" : "right";
  return { side, space: side === "right" ? rightSpace : leftSpace };
}

function computeBubblePlacement({ bw, bh, vw, vh, headRect, side, space, bottomReserved = 60 }) {
  const pad = 8;
  const gap = BUBBLE_SIDE_GAP;
  const safeBottom = Math.max(pad + 40, vh - bottomReserved);
  const maxLeft = Math.max(pad, vw - bw - pad);
  const maxTop = Math.max(pad, safeBottom - bh);

  if (space >= BUBBLE_SIDE_MIN_SPACE) {
    const rawLeft = side === "right" ? (headRect.x + headRect.width + gap) : (headRect.x - bw - gap);
    const left = clamp(rawLeft, pad, maxLeft);
    const top = clamp(headRect.y + 4, pad, maxTop);
    return { left, top, posClass: side === "right" ? "pos-right" : "pos-left" };
  }

  const aboveTop = headRect.y - bh - 12;
  if (aboveTop >= pad) {
    const cx = headRect.x + headRect.width / 2 - bw / 2;
    return { left: clamp(cx, pad, maxLeft), top: aboveTop, posClass: "pos-top" };
  }

  // 窗口极窄时停靠顶部外角，绝不压到角色胸口与身体中央
  const cornerLeft = side === "right" ? maxLeft : pad;
  return { left: cornerLeft, top: pad, posClass: "pos-float" };
}

function positionBubble() {
  if (!state.model || !bubbleEl.classList.contains("visible")) return;
  let b;
  try { b = state.model.getBounds(); } catch (e) { return; }
  const vw = window.innerWidth || 520;
  const vh = window.innerHeight || 680;
  const headRect = getHeadViewportRect(state.model, b);
  const availW = (window.screen && Number(window.screen.availWidth)) || 0;
  const screenCenterRatio = availW > 0 ? ((window.screenX || 0) + vw / 2) / availW : 0.5;
  const { side, space } = chooseBubbleSide({
    headRect,
    vw,
    prevSide: state.bubbleSide,
    screenCenterRatio,
  });
  state.bubbleSide = side;

  const targetMaxW = space >= BUBBLE_SIDE_MIN_SPACE
    ? Math.max(120, Math.min(220, Math.floor(space)))
    : Math.max(120, Math.min(210, vw - 24));
  if (state.lastBubbleMaxW !== targetMaxW) {
    state.lastBubbleMaxW = targetMaxW;
    bubbleEl.style.maxWidth = targetMaxW + "px";
  }

  const bw = bubbleEl.offsetWidth || 120;
  const bh = bubbleEl.offsetHeight || 44;
  const placed = computeBubblePlacement({
    bw,
    bh,
    vw,
    vh,
    headRect,
    side,
    space,
    bottomReserved: state.toolbarHidden ? 28 : 60,
  });
  const rx = Math.round(placed.left);
  const ry = Math.round(placed.top);
  const key = `${placed.posClass}:${rx}:${ry}`;
  if (state.lastBubblePosKey === key) return;
  state.lastBubblePosKey = key;
  bubbleEl.classList.remove("pos-top", "pos-left", "pos-right", "pos-float");
  bubbleEl.classList.add(placed.posClass);
  bubbleEl.style.left = rx + "px";
  bubbleEl.style.top = ry + "px";
  bubbleEl.style.transform = "none";
}

function _renderBubbleContent(lines, imgList, durationMs) {
  _revokeBubbleBlobs();
  bubbleEl.textContent = "";
  const cleanLines = (Array.isArray(lines) ? lines : []).map((s) => String(s || "").trim()).filter(Boolean);
  const imgs = Array.isArray(imgList) ? imgList.filter(Boolean).slice(0, 4) : [];
  bubbleEl.classList.toggle("has-media", imgs.length > 0);

  for (let i = 0; i < cleanLines.length; i += 1) {
    const p = document.createElement("div");
    if (i > 0) p.style.marginTop = "4px";
    p.textContent = cleanLines[i];
    bubbleEl.appendChild(p);
  }
  if (imgs.length) {
    const wrap = document.createElement("div");
    wrap.className = imgs.length > 1 ? "bubble-media multi" : "bubble-media";
    for (const url of imgs) {
      const img = document.createElement("img");
      attachImageWithFallback(img, url, () => {
        state.lastBubblePosKey = "";
        positionBubble();
      }, _bubbleBlobUrls);
      wrap.appendChild(img);
    }
    bubbleEl.appendChild(wrap);
  }
  const totalLen = cleanLines.join("").length;
  const baseDur = totalLen ? Math.max(5800, totalLen * 220) : 6500;
  _showBubbleEl(Number.isFinite(durationMs) ? durationMs : baseDur);
}

function showBubble(text, durationMs) {
  clearBubbleBurst();
  const cleanText = String(text || "").trim();
  _renderBubbleContent(cleanText ? [cleanText] : [], [], durationMs);
}

function showBubbleMedia(text, images, durationMs) {
  clearBubbleBurst();
  const cleanText = String(text || "").trim();
  const imgList = Array.isArray(images) ? images.filter(Boolean).slice(0, 4) : [];
  _renderBubbleContent(cleanText ? [cleanText] : [], imgList, durationMs);
}

function showBotBurstMedia(text, images, durationMs) {
  const cleanText = String(text || "").trim();
  const imgList = Array.isArray(images) ? images.filter(Boolean).slice(0, 4) : [];
  const now = Date.now();
  const inBurst = bubbleEl.classList.contains("visible") && state.bubbleBurstAt && (now - state.bubbleBurstAt < 4500);

  if (inBurst) {
    if (cleanText) state.bubbleBurstLines.push(cleanText);
    while (state.bubbleBurstLines.length > 3 || (state.bubbleBurstLines.length > 1 && state.bubbleBurstLines.join("").length > 96)) {
      state.bubbleBurstLines.shift();
    }
    if (imgList.length) {
      state.bubbleBurstImages = imgList.slice(0, 2);
      if (state.bubbleBurstLines.length > 2) state.bubbleBurstLines = state.bubbleBurstLines.slice(-2);
    }
  } else {
    state.bubbleBurstLines = cleanText ? [cleanText] : [];
    state.bubbleBurstImages = imgList;
  }
  state.bubbleBurstAt = now;
  _renderBubbleContent(state.bubbleBurstLines, state.bubbleBurstImages, durationMs);
}

// ---------- 动作 / 表情 / 精确网格 HitAreas ----------

async function playMotionWithMedia(group, forcedIndex, allowNativeMedia) {
  if (!group || !state.model) return false;
  const motions = state.modelMeta.motions || {};
  const list = Array.isArray(motions[group]) ? motions[group] : [];
  if (!list.length) return false;

  let idx = forcedIndex;
  if (typeof idx !== "number" || idx < 0 || idx >= list.length) {
    const prev = state.motionCursor[group];
    idx = list.length === 1 ? 0 : (typeof prev === "number" ? (prev + 1) % list.length : Math.floor(Math.random() * list.length));
  }
  state.motionCursor[group] = idx;
  const item = list[idx] || {};
  const priority = (PIXI.live2d.MotionPriority && PIXI.live2d.MotionPriority.FORCE) || 3;
  try { state.model.motion(group, idx, priority); } catch (e) { /* ignore */ }

  const emitNative = allowNativeMedia === true || !state.interaction.suppress_model_media;
  if (emitNative) {
    if (item.Text) showBubble(item.Text, Number(item.TextDuration) || 5500);
    if (item.Sound && state.interaction.motion_sound && !state.muted) {
      playAudio(resolveRelativeToModel(item.Sound), true);
    }
  }
  return true;
}

let _lastTouchAiTs = 0;
const GENERIC_MOTION_GROUP_RE = /^(Start|Idle|Tap|TapBody|Flick|Shake|Touch)$/i;

function formatTouchInteractionPrompt(areaLabel, motionGroup) {
  const rawArea = String(areaLabel || "").trim();
  const rawMotion = String(motionGroup || "").trim();
  const key = rawArea || (GENERIC_MOTION_GROUP_RE.test(rawMotion) ? "" : rawMotion);
  if (/头|摸头/.test(key)) return "（主人在桌面轻轻摸了摸你的头）";
  if (/左手/.test(key)) return "（主人在桌面轻轻牵住了你的左手）";
  if (/右手/.test(key)) return "（主人在桌面轻轻碰了碰你的右手）";
  if (/胸|乳/.test(key)) return "（主人在桌面戳了戳你的胸口）";
  if (/腿|摸腿/.test(key)) return "（主人在桌面轻轻碰了碰你的腿）";
  if (/下体/.test(key)) return "（主人在桌面触碰到了你的敏感部位）";
  if (rawArea && !GENERIC_MOTION_GROUP_RE.test(rawArea)) return `（主人在桌面互动，碰了碰你的「${rawArea}」）`;
  return "（主人在桌面轻轻碰了碰你）";
}

function getChatMode() {
  return state.interaction && state.interaction.chat_mode === "group" ? "group" : "private";
}

function buildOutboundPayload(text, extraMeta) {
  const mode = getChatMode();
  const meta = { msg_id: Date.now(), chat_mode: mode, live2d: true, ...(extraMeta || {}) };
  if (mode === "group") {
    return [
      meta,
      { type: "at", data: { qq: "1000000", name: "Eridanus" } },
      { type: "text", data: { text } },
    ];
  }
  return [meta, { type: "text", data: { text } }];
}

function triggerAiTouchInteraction(areaLabel, motionGroup) {
  const ws = state.webuiWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  if (now - _lastTouchAiTs < 3000) return;
  _lastTouchAiTs = now;
  clearBubbleBurst();
  const text = formatTouchInteractionPrompt(areaLabel, motionGroup);
  const payload = buildOutboundPayload(text, { msg_id: now, copilot: false });
  ws.send(JSON.stringify(payload));
  addHistory("user", "text", text);
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;
  const denom = dot00 * dot11 - dot01 * dot01;
  if (Math.abs(denom) < 1e-10) return false;
  const inv = 1 / denom;
  const u = (dot11 * dot02 - dot01 * dot12) * inv;
  const v = (dot00 * dot12 - dot01 * dot02) * inv;
  return u >= -1e-4 && v >= -1e-4 && u + v <= 1 + 1e-4;
}

function isPointInDrawableMesh(vertices, indices, mx, my) {
  if (!vertices || !indices || indices.length < 3) return false;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i] * 2;
    const i1 = indices[i + 1] * 2;
    const i2 = indices[i + 2] * 2;
    if (
      pointInTriangle(
        mx,
        my,
        vertices[i0],
        vertices[i0 + 1],
        vertices[i1],
        vertices[i1 + 1],
        vertices[i2],
        vertices[i2 + 1]
      )
    ) {
      return true;
    }
  }
  return false;
}

function rankHitAreaCandidates(candidates) {
  return candidates.slice().sort((a, b) => {
    if (a.triHit !== b.triHit) return a.triHit ? -1 : 1;
    if (a.isHelperBox !== b.isHelperBox) return a.isHelperBox ? 1 : -1;
    if (a.renderOrder !== b.renderOrder) return b.renderOrder - a.renderOrder;
    return a.area - b.area;
  });
}

function resolveModelHitNames(model, clientX, clientY) {
  let rawHits = [];
  try { rawHits = model.hitTest(clientX, clientY) || []; } catch (e) { rawHits = []; }
  if (!rawHits.length) return [];

  const im = model.internalModel;
  const core = im && im.coreModel;
  if (!im || !core || typeof model.toModelPosition !== "function") return rawHits;

  let pt;
  try {
    pt = model.toModelPosition(new PIXI.Point(clientX, clientY));
  } catch (e) {
    return rawHits;
  }

  const orders = typeof core.getDrawableRenderOrders === "function" ? core.getDrawableRenderOrders() : null;
  const scored = [];
  for (const hitName of rawHits) {
    const ha = im.hitAreas && im.hitAreas[hitName];
    const idx = ha ? ha.index : -1;
    if (idx < 0) continue;
    const op = typeof core.getDrawableOpacity === "function" ? core.getDrawableOpacity(idx) : 1;
    if (Number.isFinite(op) && op <= 0.05) continue;

    let triHit = false;
    try {
      const verts = im.getDrawableVertices(idx);
      const idxs = core.getDrawableVertexIndices(idx);
      triHit = isPointInDrawableMesh(verts, idxs, pt.x, pt.y);
    } catch (e) { /* fallback */ }

    let area = 1e9;
    try {
      const b = im.getDrawableBounds(idx);
      area = Math.max(1, b.width * b.height);
    } catch (e) { /* ignore */ }

    const isHelperBox = /^DREFTouchBox/i.test((ha && ha.id) || "");
    const renderOrder = orders ? Number(orders[idx] || 0) : 0;
    scored.push({ name: hitName, triHit, isHelperBox, renderOrder, area });
  }
  if (!scored.length) return [];
  return rankHitAreaCandidates(scored).map((item) => item.name);
}

function handleModelTap(clientX, clientY) {
  if (!state.model || !state.interaction.hit_areas) return;
  const hits = resolveModelHitNames(state.model, clientX, clientY);
  if (hits.length) {
    const defs = state.modelMeta.hitAreas || [];
    for (const hitName of hits) {
      const def = defs.find((d) => d && d.Name === hitName);
      const areaLabel = (def && (def.GroupName || def.Name)) || hitName;
      const motionGroup = (def && (def.Motion || def.GroupName || def.Name)) || hitName;
      if (state.modelMeta.motions && state.modelMeta.motions[motionGroup]) {
        playMotionWithMedia(motionGroup);
        triggerAiTouchInteraction(areaLabel, motionGroup);
        return;
      }
      triggerAiTouchInteraction(areaLabel, motionGroup);
      return;
    }
  }
  if (!hits.length && !isOpaqueModelPixel(clientX, clientY)) return;
  const nonIdle = Object.keys(state.modelMeta.motions || {}).filter((k) => k !== "Idle");
  if (nonIdle.length) {
    const pick = nonIdle[Math.floor(Math.random() * nonIdle.length)];
    playMotionWithMedia(pick);
  }
  triggerAiTouchInteraction("", "");
}

function updateGazeAt(clientX, clientY) {
  if (!state.model || !state.interaction.gaze_tracking || state.dragging) return;
  const fc = state.model.internalModel && state.model.internalModel.focusController;
  if (!fc || typeof fc.focus !== "function") return;
  const pos = state.model.position;
  const sw = (state.app && state.app.screen && state.app.screen.width) || window.innerWidth || 420;
  const sh = (state.app && state.app.screen && state.app.screen.height) || window.innerHeight || 640;
  fc.focus(
    clamp((clientX - pos.x) / Math.max(120, sw * 0.45), -1, 1),
    clamp(-(clientY - (pos.y - sh * 0.12)) / Math.max(150, sh * 0.45), -1, 1),
    false
  );
}

function bindModelInteractions(model) {
  model.interactive = true;
  model.cursor = "grab";
}

function flushPendingMove() {
  const pm = state.pendingMove;
  pm.scheduled = false;
  const { dx, dy } = pm;
  pm.dx = 0;
  pm.dy = 0;
  if (dx || dy) HOST.moveBy(dx, dy);
}

function isInUI(target) {
  return !!(
    target &&
    target.closest &&
    target.closest("#chat-bar, #bar-restore-btn, #history-panel, #l2d-controls, #ctl-toggle, #settings-modal")
  );
}

function setToolbarHidden(hidden) {
  state.toolbarHidden = !!hidden;
  const chatBar = document.getElementById("chat-bar");
  const restoreBtn = document.getElementById("bar-restore-btn");
  if (chatBar) chatBar.classList.toggle("hidden", state.toolbarHidden);
  if (restoreBtn) restoreBtn.classList.toggle("visible", state.toolbarHidden);
  state.lastBubblePosKey = "";
  positionBubble();
}

function bindGlobalInteractions() {
  const unlock = () => { ensureAudioContext(); };
  window.addEventListener("pointerdown", unlock, { once: true, passive: true });
  window.addEventListener("keydown", unlock, { once: true, passive: true });

  window.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (isInUI(event.target)) return;
    if (!isInteractiveAt(event.clientX, event.clientY)) return;
    state.pointerDown = true;
    state.dragging = false;
    state.downPos = { clientX: event.clientX, clientY: event.clientY, screenX: event.screenX, screenY: event.screenY };
    state.lastPointer.screenX = event.screenX;
    state.lastPointer.screenY = event.screenY;
  });

  window.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const localModels = (state.config && state.config.local_models) || [];
    const curId = (state.config && state.config.current_model_id) || "";
    const cur = localModels.find((m) => m.entryPath === curId);
    HOST.showContextMenu({
      gaze: !!state.interaction.gaze_tracking,
      muted: !!state.muted,
      toolbarHidden: !!state.toolbarHidden,
      suppressMedia: !!state.interaction.suppress_model_media,
      chatMode: getChatMode(),
      copilotChat: !!state.interaction.copilot_chat,
      copilotProactive: !!state.interaction.copilot_proactive,
      stickyExpr: state.stickyExpr,
      expressions: state.modelMeta.expressions,
      motions: Object.keys(state.modelMeta.motions || {}),
      models: localModels.map((m) => ({ id: m.entryPath, name: m.name, source: m.source })),
      currentModel: cur ? cur.name : "",
    });
  });

  window.addEventListener("pointermove", (event) => {
    updateMouseThrough(event.clientX, event.clientY);
    updateGazeAt(event.clientX, event.clientY);
    if (!state.pointerDown) return;
    if (!state.dragging) {
      if (Math.hypot(event.clientX - state.downPos.clientX, event.clientY - state.downPos.clientY) >= DRAG_THRESHOLD_PX) {
        state.dragging = true;
        if (state.model) state.model.cursor = "grabbing";
      } else return;
    }
    const dx = event.screenX - state.lastPointer.screenX;
    const dy = event.screenY - state.lastPointer.screenY;
    state.lastPointer.screenX = event.screenX;
    state.lastPointer.screenY = event.screenY;
    state.pendingMove.dx += dx;
    state.pendingMove.dy += dy;
    if (!state.pendingMove.scheduled) {
      state.pendingMove.scheduled = true;
      window.requestAnimationFrame(flushPendingMove);
    }
  });

  const endPointer = (event) => {
    if (!state.pointerDown) return;
    const wasDragging = state.dragging;
    state.pointerDown = false;
    state.dragging = false;
    if (state.model) state.model.cursor = "grab";
    if (!wasDragging) handleModelTap(event.clientX, event.clientY);
  };
  window.addEventListener("pointerup", endPointer);
  window.addEventListener("pointercancel", endPointer);

  window.addEventListener("wheel", (event) => {
    if (!state.model || isInUI(event.target)) return;
    event.preventDefault();
    const factor = event.deltaY > 0 ? 0.92 : 1.085;
    state.scale = clamp(state.scale * factor, 0.06, 0.95);
    layoutModel();
    syncDesktopWindowSizeToModel(false);
    savePrefs({ window: { ...(state.config.window || {}), scale: state.scale } });
  }, { passive: false });

  window.addEventListener("keydown", (event) => {
    if (!state.interaction.key_triggers) return;
    const tag = (event.target && event.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    const keyCode = event.keyCode || (event.key && event.key.length === 1 ? event.key.toUpperCase().charCodeAt(0) : 0);
    for (const item of state.modelMeta.keyTriggers || []) {
      if (Number(item.Input) === keyCode) {
        if (item.ToggleExpression) toggleStickyExpression(item.ToggleExpression);
        else if (item.DownMtn) playMotionWithMedia(item.DownMtn);
        break;
      }
    }
  });

  // 拖放 .wpk / .lpk 直接解包加载
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    const f = files[0];
    if (/\.(wpk|lpk)$/i.test(f.name) && f.path) {
      await runImportWpk(f.path);
    }
  });
}

function savePrefs(patch) {
  if (typeof HOST.saveConfig === "function") {
    HOST.saveConfig(patch).then((nextCfg) => { if (nextCfg) state.config = nextCfg; }).catch(() => {});
  }
}

function toggleStickyExpression(name) {
  if (!name || state.stickyExpr === name) {
    state.stickyExpr = "";
    applyExpression("");
    if (name) showBubble(`已关闭：${name}`, 1800);
  } else {
    state.stickyExpr = name;
    applyExpression(name);
    showBubble(`已启用：${name}`, 1800);
  }
  refreshControlsUI();
}

async function runImportWpk(optionalPath) {
  setStatus("正在解包模型包…");
  const res = await HOST.importWpk(optionalPath);
  if (!res || res.canceled) {
    setStatus("");
    return;
  }
  if (!res.ok) {
    setStatus("");
    showBubble("导入失败：" + (res.error || "未知错误"), 5000);
    return;
  }
  state.config = res.state;
  await loadModel(toFileUrl(res.entryPath));
  showBubble(`已导入并加载：${res.title}（${res.fileCount} 个文件）`, 3200);
}

// ---------- 控制面板与连接设置 ----------

function openSettingsModal(open) {
  const modal = document.getElementById("settings-modal");
  if (!modal) return;
  if (open) {
    const panel = document.getElementById("l2d-controls");
    const toggleBtn = document.getElementById("ctl-toggle");
    if (panel) panel.classList.remove("open");
    if (toggleBtn) toggleBtn.classList.remove("active");
    const c = state.config || {};
    document.getElementById("cfg-server-url").value = c.server_url || "http://127.0.0.1:5007";
    document.getElementById("cfg-auth-mode").value = c.auth_mode === "live2d" ? "live2d" : "webui";
    document.getElementById("cfg-account").value = c.account || "";
    document.getElementById("cfg-password").value = c.password || "";
    document.getElementById("cfg-l2d-password").value = c.live2d_password || "";
    document.getElementById("cfg-remember").checked = Boolean(c.remember_credentials);
    const ttsCfg = c.tts || {};
    const directEl = document.getElementById("cfg-tts-direct-url");
    const keyEl = document.getElementById("cfg-tts-api-key");
    const spkEl = document.getElementById("cfg-tts-speaker");
    if (directEl) directEl.value = ttsCfg.direct_url || "";
    if (keyEl) keyEl.value = ttsCfg.api_key || "";
    if (spkEl) spkEl.value = ttsCfg.speaker || "";
    syncAuthFieldsVisibility();
    modal.classList.add("open");
  } else {
    modal.classList.remove("open");
  }
}

function syncAuthFieldsVisibility() {
  const mode = document.getElementById("cfg-auth-mode").value;
  document.getElementById("cfg-webui-fields").style.display = mode === "webui" ? "flex" : "none";
  document.getElementById("cfg-l2d-fields").style.display = mode === "live2d" ? "flex" : "none";
}

function setupSettingsUI() {
  const modal = document.getElementById("settings-modal");
  const msgEl = document.getElementById("settings-msg");
  const authSel = document.getElementById("cfg-auth-mode");
  if (!modal) return;

  authSel.addEventListener("change", syncAuthFieldsVisibility);
  document.getElementById("settings-close").addEventListener("click", () => openSettingsModal(false));

  const collectForm = () => ({
    server_url: document.getElementById("cfg-server-url").value.trim(),
    auth_mode: authSel.value,
    account: document.getElementById("cfg-account").value.trim(),
    password: document.getElementById("cfg-password").value,
    live2d_password: document.getElementById("cfg-l2d-password").value,
    remember_credentials: document.getElementById("cfg-remember").checked,
    tts: {
      ...((state.config && state.config.tts) || {}),
      direct_url: (document.getElementById("cfg-tts-direct-url")?.value || "").trim(),
      api_key: (document.getElementById("cfg-tts-api-key")?.value || "").trim(),
      speaker: (document.getElementById("cfg-tts-speaker")?.value || "").trim(),
    },
  });

  document.getElementById("cfg-save-btn").addEventListener("click", async () => {
    const form = collectForm();
    state.config = await HOST.saveConfig(form);
    const du = state.config && state.config.tts && state.config.tts.direct_url;
    msgEl.textContent = du
      ? `✅ 已保存（BreezeTTS 流式直连：${du}），正在重连…`
      : "✅ 已保存（走 Eridanus 服务端流式代理），正在重连…";
    reconnectWebui();
  });

  document.getElementById("cfg-test-btn").addEventListener("click", async () => {
    const form = collectForm();
    msgEl.textContent = "正在登录鉴权并探测服务端…";
    const res = await HOST.testLogin({ ...form, auth_token: state.config && state.config.auth_token });
    if (res && res.ok) {
      state.config = res.state;
      const du = state.config && state.config.tts && state.config.tts.direct_url;
      const ttsNote = du ? `｜TTS 直连已生效` : "";
      msgEl.textContent = res.warning
        ? `⚠️ ${res.warning}（${res.latencyMs} ms${ttsNote}）`
        : `✅ 连接与鉴权成功（${res.latencyMs} ms${ttsNote}）`;
      reconnectWebui();
      if (!state.model && res.serverConfig && res.serverConfig.model_url) {
        await loadModel(apiUrl(res.serverConfig.model_url));
      }
    } else {
      msgEl.textContent = "❌ " + ((res && res.error) || "连接失败");
    }
  });

  document.getElementById("cfg-import-wpk").addEventListener("click", async () => {
    await runImportWpk();
  });
  document.getElementById("cfg-import-dir").addEventListener("click", async () => {
    const res = await HOST.importFolder();
    if (res && res.ok) {
      state.config = res.state;
      await loadModel(toFileUrl(res.entryPath));
      msgEl.textContent = "✅ 已导入本地模型目录";
    } else if (res && res.error) {
      msgEl.textContent = "❌ " + res.error;
    }
  });
}

function refreshControlsUI() {
  const modelSel = document.getElementById("model-select");
  const exprSel = document.getElementById("expr-select");
  const motionSel = document.getElementById("motion-select");
  const gazeBtn = document.getElementById("toggle-gaze");
  const muteBtn = document.getElementById("toggle-mute");
  const suppressBtn = document.getElementById("toggle-suppress-media");
  const chatModeBtn = document.getElementById("toggle-chat-mode");
  const copilotChatBtn = document.getElementById("toggle-copilot-chat");
  const copilotProBtn = document.getElementById("toggle-copilot-proactive");

  if (modelSel && state.config) {
    modelSel.innerHTML = "";
    const locals = state.config.local_models || [];
    if (!locals.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "模型：请先导入 .wpk/.lpk";
      modelSel.appendChild(opt);
    } else {
      for (const m of locals) {
        const opt = document.createElement("option");
        opt.value = m.entryPath;
        opt.textContent = `模型：${m.name}`;
        if (m.entryPath === state.config.current_model_id) opt.selected = true;
        modelSel.appendChild(opt);
      }
    }
  }
  if (exprSel) {
    exprSel.innerHTML = "<option value=''>表情：默认</option>";
    for (const name of state.modelMeta.expressions || []) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = "表情：" + name;
      if (state.stickyExpr === name) opt.selected = true;
      exprSel.appendChild(opt);
    }
  }
  if (motionSel) {
    motionSel.innerHTML = "<option value=''>触发动作…</option>";
    for (const grp of Object.keys(state.modelMeta.motions || {})) {
      const opt = document.createElement("option");
      opt.value = grp;
      opt.textContent = "动作：" + grp;
      motionSel.appendChild(opt);
    }
  }

  const syncBtn = (btn, on, textOn, textOff) => {
    if (!btn) return;
    btn.classList.toggle("on", !!on);
    btn.textContent = on ? textOn : textOff;
  };
  syncBtn(gazeBtn, state.interaction.gaze_tracking, "✓ 视线跟随", "视线跟随");
  syncBtn(muteBtn, !state.muted, "✓ 语音开启", "静音中");
  syncBtn(suppressBtn, state.interaction.suppress_model_media, "✓ 屏蔽原模语音/台词", "保留原模语音/台词");
  syncBtn(chatModeBtn, getChatMode() === "private", "✓ 私聊模式（共享QQ私聊）", "群聊模式（支持纯指令）");
  syncBtn(copilotChatBtn, state.interaction.copilot_chat, "✓ 副驾驶", "副驾驶(关)");
  syncBtn(copilotProBtn, state.interaction.copilot_proactive, "✓ 主动看", "主动看");
  const volSlider = document.getElementById("volume-slider");
  const volLabel = document.getElementById("volume-label");
  const pct = Math.round(clamp(Number(state.volume), 0, 1) * 100);
  if (volSlider) volSlider.value = String(pct);
  if (volLabel) volLabel.textContent = `音量 ${pct}%`;
}

function setupControlsUI() {
  const toggleBtn = document.getElementById("ctl-toggle");
  const panel = document.getElementById("l2d-controls");
  if (toggleBtn && panel) {
    toggleBtn.addEventListener("click", () => {
      const open = panel.classList.toggle("open");
      toggleBtn.classList.toggle("active", open);
    });
  }
  document.getElementById("open-settings").addEventListener("click", () => openSettingsModal(true));
  document.getElementById("import-wpk-btn").addEventListener("click", () => runImportWpk());
  document.getElementById("model-select").addEventListener("change", async (e) => {
    if (!e.target.value) return;
    state.config = await HOST.setLocalModel(e.target.value);
    await loadModel(toFileUrl(e.target.value));
  });
  document.getElementById("expr-select").addEventListener("change", (e) => {
    state.stickyExpr = e.target.value || "";
    applyExpression(state.stickyExpr);
  });
  document.getElementById("motion-select").addEventListener("change", (e) => {
    if (e.target.value) {
      playMotionWithMedia(e.target.value);
      e.target.value = "";
    }
  });
  document.getElementById("toggle-gaze").addEventListener("click", () => {
    state.interaction.gaze_tracking = !state.interaction.gaze_tracking;
    savePrefs({ interaction: state.interaction });
    refreshControlsUI();
  });
  document.getElementById("toggle-mute").addEventListener("click", () => {
    state.muted = !state.muted;
    if (state.muted) stopCurrentAudio();
    applyAudioVolume(state.volume, false);
    refreshControlsUI();
  });
  const volSlider = document.getElementById("volume-slider");
  if (volSlider) {
    volSlider.addEventListener("input", (e) => {
      const v = Number(e.target.value) / 100;
      if (state.muted && v > 0) state.muted = false;
      applyAudioVolume(v, false);
      refreshControlsUI();
    });
    volSlider.addEventListener("change", (e) => {
      applyAudioVolume(Number(e.target.value) / 100, true);
    });
  }
  document.getElementById("toggle-suppress-media").addEventListener("click", () => {
    state.interaction.suppress_model_media = !state.interaction.suppress_model_media;
    savePrefs({ interaction: state.interaction });
    refreshControlsUI();
  });
  document.getElementById("toggle-chat-mode").addEventListener("click", () => {
    state.interaction.chat_mode = getChatMode() === "private" ? "group" : "private";
    savePrefs({ interaction: state.interaction });
    refreshControlsUI();
  });
  document.getElementById("toggle-copilot-chat").addEventListener("click", () => {
    state.interaction.copilot_chat = !state.interaction.copilot_chat;
    savePrefs({ interaction: state.interaction });
    refreshControlsUI();
  });
  document.getElementById("toggle-copilot-proactive").addEventListener("click", () => {
    state.interaction.copilot_proactive = !state.interaction.copilot_proactive;
    savePrefs({ interaction: state.interaction });
    restartProactiveCopilotLoop();
    refreshControlsUI();
  });
  document.getElementById("reset-pose-btn").addEventListener("click", () => {
    state.stickyExpr = "";
    applyExpression("");
    resetModelPose();
    startIdleIfAvailable();
    refreshControlsUI();
  });

  if (typeof HOST.onMenuAction === "function") {
    HOST.onMenuAction(async (action) => {
      if (!action) return;
      if (action.type === "open-settings") openSettingsModal(true);
      else if (action.type === "import-wpk") await runImportWpk();
      else if (action.type === "toggle-gaze") document.getElementById("toggle-gaze").click();
      else if (action.type === "toggle-mute") document.getElementById("toggle-mute").click();
      else if (action.type === "toggle-toolbar") setToolbarHidden(!state.toolbarHidden);
      else if (action.type === "toggle-suppress-media") document.getElementById("toggle-suppress-media").click();
      else if (action.type === "toggle-chat-mode") document.getElementById("toggle-chat-mode").click();
      else if (action.type === "toggle-copilot-chat") document.getElementById("toggle-copilot-chat").click();
      else if (action.type === "toggle-copilot-proactive") document.getElementById("toggle-copilot-proactive").click();
      else if (action.type === "copilot-observe-now") triggerCopilotObserve(false);
      else if (action.type === "toggle-controls" && panel) {
        const open = panel.classList.toggle("open");
        if (toggleBtn) toggleBtn.classList.toggle("active", open);
      } else if (action.type === "expression") {
        state.stickyExpr = action.name || "";
        applyExpression(state.stickyExpr);
        refreshControlsUI();
      } else if (action.type === "motion" && action.group) {
        playMotionWithMedia(action.group);
      } else if (action.type === "switch-model" && action.target) {
        state.config = await HOST.setLocalModel(action.target);
        await loadModel(toFileUrl(action.target));
      } else if (action.type === "reset-pose") {
        document.getElementById("reset-pose-btn").click();
      }
    });
  }
}

// ---------- 桌面屏幕感知副驾驶（采集本机画面上传至远程后端） ----------

async function buildCopilotMeta() {
  const cap = await HOST.captureScreen();
  const meta = {};
  if (cap && cap.image_data_url) meta.copilot_image = cap.image_data_url;
  if (cap && (cap.window_title || cap.process_name)) {
    meta.copilot_window = { title: cap.window_title || "", process: cap.process_name || "" };
  }
  return meta;
}

async function triggerCopilotObserve(isProactive) {
  const ws = state.webuiWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    if (!isProactive) showBubble("未连接到 Eridanus 后端(/api/ws)，请先在⚙配置并登录。", 3500);
    return;
  }
  if (!isProactive) showBubble("👀 正在看你的屏幕…", 3500);
  const capMeta = await buildCopilotMeta();
  const promptText = isProactive
    ? "（看了一眼你现在正在操作的电脑屏幕）"
    : "看看我现在电脑屏幕上正在做什么，给我点反应或帮帮我";
  const payload = buildOutboundPayload(promptText, { copilot: true, proactive_copilot: !!isProactive, ...capMeta });
  ws.send(JSON.stringify(payload));
}

function restartProactiveCopilotLoop() {
  if (state.copilotTimer) {
    window.clearInterval(state.copilotTimer);
    state.copilotTimer = 0;
  }
  if (!state.interaction.copilot_proactive) return;
  const intervalMs = Math.max(15000, Number(state.interaction.copilot_interval_sec || 45) * 1000);
  state.copilotTimer = window.setInterval(async () => {
    if (!state.interaction.copilot_proactive) return;
    if (!state.webuiWs || state.webuiWs.readyState !== WebSocket.OPEN) return;
    try {
      const res = await HOST.checkCopilot(state.interaction.copilot_interval_sec || 45);
      if (res && res.changed) triggerCopilotObserve(true);
    } catch (e) { /* ignore */ }
  }, intervalMs);
}

// ---------- WebSocket 通讯（单连接防叠加 + 帧去重） ----------

let _wsGen = 0;
let _wsReconnectTimer = 0;
let _wsHeartbeatTimer = 0;
let _wsLastReloginAt = 0;
let _wsAuthWarnShown = false;
const _recentBotFrames = new Map();

function _stopWsHeartbeat() {
  if (_wsHeartbeatTimer) {
    window.clearInterval(_wsHeartbeatTimer);
    _wsHeartbeatTimer = 0;
  }
}

function _isDuplicateBotFrame(m, segs) {
  const now = Date.now();
  for (const [k, ts] of _recentBotFrames.entries()) {
    if (now - ts > 5000) _recentBotFrames.delete(k);
  }
  const key = (m && m.echo ? `e:${m.echo}` : `s:${JSON.stringify(segs)}`);
  if (_recentBotFrames.has(key)) return true;
  _recentBotFrames.set(key, now);
  return false;
}

function reconnectWebui() {
  _wsAuthWarnShown = false;
  _stopWsHeartbeat();
  if (_wsReconnectTimer) {
    window.clearTimeout(_wsReconnectTimer);
    _wsReconnectTimer = 0;
  }
  _wsGen += 1;
  if (state.webuiWs) {
    const old = state.webuiWs;
    state.webuiWs = null;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try { old.close(); } catch (e) { /* ignore */ }
  }
  connectWebui();
}

function connectWebui() {
  _stopWsHeartbeat();
  if (_wsReconnectTimer) {
    window.clearTimeout(_wsReconnectTimer);
    _wsReconnectTimer = 0;
  }
  if (state.webuiWs) {
    const old = state.webuiWs;
    state.webuiWs = null;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try { old.close(); } catch (e) { /* ignore */ }
  }
  const gen = ++_wsGen;
  let unauthStreak = 0;
  let backoffMs = 2500;

  const connect = () => {
    if (gen !== _wsGen) return;
    const base = serverBase();
    const wsBase = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    const url = appendAuthQuery(`${wsBase}/api/ws`);
    let opened = false;
    const ws = new WebSocket(url);
    state.webuiWs = ws;
    ws.onopen = () => {
      if (gen !== _wsGen) { try { ws.close(); } catch (e) { /* ignore */ } return; }
      opened = true;
      unauthStreak = 0;
      backoffMs = 2500;
      _wsAuthWarnShown = false;
      console.log("[live2d] 已连接 Eridanus /api/ws");
      _stopWsHeartbeat();
      _wsHeartbeatTimer = window.setInterval(() => {
        if (gen !== _wsGen || state.webuiWs !== ws || ws.readyState !== WebSocket.OPEN) {
          _stopWsHeartbeat();
          return;
        }
        try { ws.send(JSON.stringify({ action: "ping", ts: Date.now() })); } catch (e) { /* ignore */ }
      }, 25000);
    };
    ws.onmessage = (msg) => {
      if (gen !== _wsGen) return;
      let frame;
      try { frame = JSON.parse(msg.data); } catch (err) { return; }
      handleWebuiFrame(frame);
    };
    ws.onclose = async (ev) => {
      if (gen !== _wsGen) return;
      _stopWsHeartbeat();
      if (state.webuiWs === ws) state.webuiWs = null;
      const code = ev && typeof ev.code === "number" ? ev.code : 0;
      const likelyAuthFail = code === 1008 || (!opened && ++unauthStreak >= 2);
      if (likelyAuthFail && typeof HOST.silentRelogin === "function") {
        const now = Date.now();
        if (now - _wsLastReloginAt >= 8000) {
          _wsLastReloginAt = now;
          console.info("[live2d] WebSocket 鉴权失效，尝试自动静默续签…");
          const rel = await HOST.silentRelogin().catch(() => null);
          if (gen !== _wsGen) return;
          if (rel && rel.ok && rel.state) {
            state.config = rel.state;
            unauthStreak = 0;
            backoffMs = 2500;
            console.info("[live2d] 自动静默续签成功，立即重连 /api/ws");
            _wsReconnectTimer = window.setTimeout(connect, 300);
            return;
          }
          if (rel && rel.noCredentials) {
            if (!_wsAuthWarnShown) {
              _wsAuthWarnShown = true;
              showBubble("登录会话已过期，请在 ⚙ 重新登录（勾选记住密码可自动无感续签）", 6000);
            }
            backoffMs = Math.min(60000, Math.max(15000, backoffMs * 2));
            _wsReconnectTimer = window.setTimeout(connect, backoffMs);
            return;
          }
        }
        backoffMs = Math.min(30000, Math.round(backoffMs * 1.8));
      } else {
        backoffMs = opened ? 2500 : Math.min(15000, Math.round(backoffMs * 1.5));
      }
      _wsReconnectTimer = window.setTimeout(connect, backoffMs);
    };
    ws.onerror = () => {
      try { ws.close(); } catch (e) { /* ignore */ }
    };
  };
  connect();
}

function handleWebuiFrame(t) {
  if (!t || typeof t !== "object") return;
  if (t.action === "pong" || t.action === "ping") return;
  if (t.action === "live2d_control") {
    const p = t.params || {};
    if (p.reset_expression) {
      state.stickyExpr = "";
      applyExpression("");
    }
    if (p.expression) applyExpression(p.expression);
    if (p.motion) playMotion(p.motion);
    return;
  }
  const m = t.action ? t : t.message;
  if (!m || Array.isArray(m) || typeof m !== "object") return;
  const segs = extractBotSegments(m);
  if (segs.length && !_isDuplicateBotFrame(m, segs)) renderBotSegments(segs);
}

function extractBotSegments(m) {
  const params = (m && m.params) || {};
  switch (m && m.action) {
    case "send_group_msg":
    case "send_private_msg":
      return Array.isArray(params.message) ? params.message : [];
    case "send_group_forward_msg":
    case "send_private_forward_msg": {
      const out = [];
      for (const node of params.messages || []) {
        const content = (node && node.data && node.data.content) || (node && node.content);
        if (Array.isArray(content)) out.push(...content);
        else if (typeof content === "string" && content.trim()) out.push({ type: "text", data: { text: content } });
      }
      return out;
    }
    case "upload_group_file":
    case "upload_private_file":
      return [{ type: "file", data: { file: params.file || params.url, name: params.name || params.file_name || "" } }];
    default:
      return [];
  }
}

function segmentsToBuckets(segments) {
  const texts = [];
  const images = [];
  const files = [];
  const labels = [];
  const looksLikePathOrUrl = (v) => /^(https?:\/\/|data:|base64:\/\/|file:\/\/|\/api\/)/i.test(v) || /[\\/]/.test(v);
  for (const seg of segments || []) {
    if (!seg || !seg.type) continue;
    const data = seg.data || {};
    if (seg.type === "text" && data.text) texts.push(String(data.text));
    else if (seg.type === "image" || seg.type === "mface") {
      const rawFile = String(data.file || "").trim();
      const rawUrl = String(data.url || "").trim();
      const preferUrl = seg.type === "mface" || (!looksLikePathOrUrl(rawFile) && looksLikePathOrUrl(rawUrl));
      const primaryRaw = preferUrl ? (rawUrl || rawFile) : (rawFile || rawUrl);
      const secondaryRaw = preferUrl ? rawFile : rawUrl;
      const primary = mediaUrl(primaryRaw);
      const secondary = secondaryRaw && secondaryRaw !== primaryRaw ? mediaUrl(secondaryRaw) : "";
      if (primary) {
        if (secondary && secondary !== primary) _imageFallbackMap.set(primary, secondary);
        images.push(primary);
      }
    } else if (seg.type === "video") labels.push("🎬 视频");
    else if (seg.type === "file") {
      const url = mediaUrl(data.file || data.url, data.name);
      if (url) files.push({ url, name: data.name || "" });
    }
  }
  return { texts, images, files, labels };
}

async function renderBotSegments(segments) {
  const { texts, images, files, labels } = segmentsToBuckets(segments);
  for (const url of images) addHistory("bot", "image", url);
  for (const f of files) {
    if (!images.length && !texts.length) {
      showBotBurstMedia("📎 文件" + (f.name ? `：${f.name}` : "") + "（可在历史记录中点击下载）", []);
    }
    addHistory("bot", "file", f.url, { name: f.name });
  }

  const joined = texts.join("\n");
  if (joined || images.length) showBotBurstMedia(joined, images);
  if (joined) {
    addHistory("bot", "text", joined);
    const speakText = stripParenthetical(joined);
    let ttsPromise = Promise.resolve();
    if (speakText) {
      const myGen = _ttsGen;
      const respPromise = requestTTSStream(speakText);
      // 保留并发首包预取速度，同时通过单调顺序链严格按消息到达顺序流式播放（边收边播 + 不倒叙）
      ttsPromise = (_ttsOrderChain = _ttsOrderChain
        .catch(() => {})
        .then(async () => {
          const resp = await respPromise;
          if (resp && myGen === _ttsGen && !state.muted) await playTTSResponse(resp, myGen);
        })
        .catch((e) => {
          console.error("[live2d] TTS 合成失败:", e);
          setStatus("语音失败: " + (e && e.message ? e.message : e));
          window.setTimeout(() => setStatus(""), 4000);
        }));
    }
    const exprPromise = classifyEmotion(joined).then((p) => { if (p) applyEmotionPlan(p); }).catch(() => null);
    await Promise.all([ttsPromise, exprPromise]);
  }
  for (const lb of labels) {
    showBotBurstMedia(lb, []);
    addHistory("bot", "text", lb);
  }
}

// ---------- 表情/动作兜底调度 ----------

function applyExpression(name) {
  if (!state.model) return;
  try {
    if (name) {
      if (!state.modelMeta.expressions.includes(name)) return;
      state.model.expression(name);
    } else {
      const em = state.model.internalModel && state.model.internalModel.motionManager && state.model.internalModel.motionManager.expressionManager;
      if (em && typeof em.resetExpression === "function") em.resetExpression();
    }
  } catch (e) { /* ignore */ }
}

function playMotion(group) {
  if (!group || !state.model || !state.modelMeta.motions || !state.modelMeta.motions[group]) return;
  try {
    const list = state.modelMeta.motions[group];
    const idx = list.length > 1 ? Math.floor(Math.random() * list.length) : 0;
    const priority = (PIXI.live2d.MotionPriority && PIXI.live2d.MotionPriority.NORMAL) || 2;
    state.model.motion(group, idx, priority);
  } catch (e) { /* ignore */ }
}

function pickAvailableMotion(candidates) {
  const motions = state.modelMeta.motions || {};
  for (const name of candidates) if (name && Array.isArray(motions[name]) && motions[name].length) return name;
  return "";
}

function pickAvailableExpression(candidates) {
  const exprs = state.modelMeta.expressions || [];
  for (const name of candidates) if (name && exprs.includes(name)) return name;
  return "";
}

function keywordClassify(text) {
  const t = String(text || "");
  const has = (re) => re.test(t);
  let emotion = "";
  let scene = "";
  if (has(/(你好|早安|晚安|嗨|hello|hi)/i)) scene = "greeting";
  else if (has(/(再见|拜拜|下次见|bye)/i)) scene = "farewell";
  if (has(/(呜呜|哭|泪流|伤心)/)) emotion = "cry";
  else if (has(/(难过|委屈|遗憾|抱歉|对不起)/)) emotion = "sad";
  else if (has(/(生气|讨厌|可恶|烦死|气死)/)) emotion = "angry";
  else if (has(/(困惑|疑惑|不懂|啊\?|为什么)/)) emotion = "confused";
  else if (has(/(喜欢你|爱你|抱抱|亲亲|戒指|结婚)/)) emotion = "love";
  else if (has(/(害羞|脸红|不好意思)/)) emotion = "shy";
  else if (has(/(哈哈|开心|高兴|棒|太好了)/)) emotion = "happy";

  let motion = "";
  let expression = "";
  if (emotion === "happy" || scene === "greeting") {
    motion = pickAvailableMotion(["Happy", "Tap", "Start", "头"]);
    expression = pickAvailableExpression(["开心", "Happy", "戒指"]);
  } else if (emotion === "sad" || emotion === "cry") {
    motion = pickAvailableMotion(["Sad", "Cry", "左手", "头"]);
    expression = pickAvailableExpression(["难过", "伤心", "Sad"]);
  } else if (emotion === "angry") {
    motion = pickAvailableMotion(["Angry", "右手"]);
    expression = pickAvailableExpression(["生气", "Angry"]);
  } else if (emotion === "love" || emotion === "shy") {
    motion = pickAvailableMotion(["Shy", "Love", "头", "乳"]);
    expression = pickAvailableExpression(["害羞", "爱心", "戒指"]);
  }
  return { emotion, scene, motion, expression };
}

function applyEmotionPlan(plan) {
  if (!plan) return;
  if (plan.expression) {
    applyExpression(plan.expression);
    if (state.expressionResetTimer) window.clearTimeout(state.expressionResetTimer);
    state.expressionResetTimer = window.setTimeout(() => applyExpression(state.stickyExpr || ""), 6000);
  }
  if (plan.motion) playMotion(plan.motion);
}

async function classifyEmotion(text) {
  const kw = keywordClassify(text);
  const exprList = state.modelMeta.expressions || [];
  const motionList = Object.keys(state.modelMeta.motions || {}).filter((k) => k !== "Idle");
  if (!exprList.length && !motionList.length) return kw;

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 3500);
  try {
    const prompt = `根据以下回复，从可用表情 [${exprList.join(", ") || "无"}] 与可用动作 [${motionList.join(", ") || "无"}] 中选出最匹配的一项。仅返回 JSON：{"emotion":"","expression":"","motion":""}\n回复：${text}`;
    const resp = await fetch(
      apiUrl("/live2dchat/llm"),
      fetchOpts({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
        signal: controller.signal,
      })
    );
    if (!resp.ok) return kw;
    const data = await resp.json();
    const raw = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const m = String(raw || "").match(/\{[^{}]*\}/);
    if (!m) return kw;
    const obj = JSON.parse(m[0]);
    return {
      emotion: obj.emotion || kw.emotion,
      expression: exprList.includes(obj.expression) ? obj.expression : kw.expression,
      motion: motionList.includes(obj.motion) ? obj.motion : kw.motion,
    };
  } catch (e) {
    return kw;
  } finally {
    window.clearTimeout(timer);
  }
}

// ---------- 聊天输入条与历史 ----------

function setupChatUI() {
  const input = document.getElementById("chat-input");
  const sendBtn = document.getElementById("chat-send");
  const observeBtn = document.getElementById("copilot-observe");
  const panel = document.getElementById("history-panel");

  const sendChat = async () => {
    const text = (input.value || "").trim();
    if (!text) return;
    const ws = state.webuiWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showBubble("未连接到 Eridanus 后端(/api/ws)，请点击⚙先登录配置。");
      return;
    }
    const useCopilot = !!state.interaction.copilot_chat;
    const capMeta = useCopilot ? await buildCopilotMeta() : {};
    const payload = buildOutboundPayload(text, { copilot: useCopilot, ...capMeta });
    ws.send(JSON.stringify(payload));
    clearBubbleBurst();
    addHistory("user", "text", text);
    input.value = "";
  };

  sendBtn.addEventListener("click", sendChat);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendChat();
    }
  });
  observeBtn.addEventListener("click", () => triggerCopilotObserve(false));
  document.getElementById("history-toggle").addEventListener("click", () => {
    panel.classList.toggle("open");
    if (panel.classList.contains("open")) renderHistory();
  });
  document.getElementById("history-close").addEventListener("click", () => panel.classList.remove("open"));
  document.getElementById("history-clear").addEventListener("click", () => {
    state.history = [];
    saveHistory();
    renderHistory();
  });
  const hideBarBtn = document.getElementById("hide-bar-btn");
  if (hideBarBtn) hideBarBtn.addEventListener("click", () => setToolbarHidden(true));
  const restoreBarBtn = document.getElementById("bar-restore-btn");
  if (restoreBarBtn) restoreBarBtn.addEventListener("click", () => setToolbarHidden(false));
  const minBtn = document.getElementById("min-btn");
  if (minBtn) minBtn.addEventListener("click", () => { if (typeof HOST.hideWindow === "function") HOST.hideWindow(); });
  document.getElementById("quit-btn").addEventListener("click", () => HOST.quit());
}

const HISTORY_KEY = "eridanus_live2d_history";
const HISTORY_MAX = 300;

function loadHistory() {
  try { state.history = JSON.parse(window.localStorage.getItem(HISTORY_KEY) || "[]"); } catch (e) { state.history = []; }
}

function saveHistory() {
  try {
    const compact = state.history
      .slice(-HISTORY_MAX)
      .filter((it) => !(it && typeof it.content === "string" && it.content.startsWith("data:image/") && it.content.length > 32768));
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(compact));
  } catch (e) { /* ignore */ }
}

function addHistory(role, kind, content, extra) {
  state.history.push({ role, kind, content, ts: Date.now(), ...(extra || {}) });
  if (state.history.length > HISTORY_MAX) state.history = state.history.slice(-HISTORY_MAX);
  saveHistory();
  const panel = document.getElementById("history-panel");
  if (panel && panel.classList.contains("open")) renderHistory();
}

async function downloadUrl(url, suggestedName) {
  if (!url) return;
  try {
    const resp = await fetch(url, fetchOpts());
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const ctype = (resp.headers.get("content-type") || "").toLowerCase();
    if (ctype.includes("application/json")) {
      let msg = "下载失败";
      try { const j = await resp.json(); msg = j.error || msg; } catch (e) { /* ignore */ }
      throw new Error(msg);
    }
    const buf = await resp.arrayBuffer();
    let name = suggestedName;
    if (!name) {
      const clean = String(url).split(/[?#]/)[0];
      name = decodeURIComponent(clean.split("/").pop() || "") || "download";
    }
    await HOST.saveFile(name, new Uint8Array(buf));
  } catch (err) {
    showBubble("保存失败：" + (err && err.message ? err.message : err));
  }
}

function renderHistory() {
  const log = document.getElementById("history-log");
  if (!log) return;
  while (_historyBlobUrls.length) {
    try { URL.revokeObjectURL(_historyBlobUrls.pop()); } catch (e) { /* ignore */ }
  }
  log.innerHTML = "";
  for (const item of state.history || []) {
    const line = document.createElement("div");
    line.className = `h-line ${item.role === "user" ? "h-user" : "h-bot"}`;
    if (item.kind === "image") {
      const img = document.createElement("img");
      attachImageWithFallback(img, item.content, null, _historyBlobUrls);
      img.style.cursor = "pointer";
      img.title = "点击保存原图";
      img.addEventListener("click", () => downloadUrl(item.content, item.name));
      line.appendChild(img);
    } else if (item.kind === "file") {
      line.textContent = "📎 " + (item.name || "文件（点击保存）");
      line.style.cursor = "pointer";
      line.addEventListener("click", () => downloadUrl(item.url || item.content, item.name));
    } else {
      line.textContent = item.content;
    }
    log.appendChild(line);
  }
  log.scrollTop = log.scrollHeight;
}

// ---------- 像素级穿透 ----------

const _pixelPatch = new Uint8Array(5 * 5 * 4);

function isOpaqueModelPixel(clientX, clientY) {
  if (!state.model || !state.app || !state.app.renderer) return false;
  try {
    const b = state.model.getBounds();
    const pad = 4;
    if (clientX < b.x - pad || clientX > b.x + b.width + pad || clientY < b.y - pad || clientY > b.y + b.height + pad) {
      return false;
    }
    const gl = state.app.renderer.gl;
    if (!gl || !gl.drawingBufferWidth || !gl.drawingBufferHeight) return true;
    const scaleX = gl.drawingBufferWidth / Math.max(1, window.innerWidth);
    const scaleY = gl.drawingBufferHeight / Math.max(1, window.innerHeight);
    const cx = Math.round(clientX * scaleX);
    const cy = Math.round(gl.drawingBufferHeight - 1 - clientY * scaleY);
    const rx = clamp(cx - 2, 0, Math.max(0, gl.drawingBufferWidth - 5));
    const ry = clamp(cy - 2, 0, Math.max(0, gl.drawingBufferHeight - 5));
    const rw = Math.min(5, gl.drawingBufferWidth - rx);
    const rh = Math.min(5, gl.drawingBufferHeight - ry);
    if (rw <= 0 || rh <= 0) return false;
    gl.readPixels(rx, ry, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, _pixelPatch);
    for (let i = 0; i < rw * rh; i += 1) {
      if (_pixelPatch[i * 4 + 3] > 8) return true;
    }
    return false;
  } catch (e) {
    return true;
  }
}

function isInteractiveAt(clientX, clientY) {
  if (state.dragging) return true;
  const el = document.elementFromPoint(clientX, clientY);
  if (isInUI(el)) return true;
  return isOpaqueModelPixel(clientX, clientY);
}

let _lastMouseThroughAt = 0;
function updateMouseThrough(clientX, clientY) {
  const now = performance.now();
  if (now - _lastMouseThroughAt < 45) return;
  _lastMouseThroughAt = now;
  const ignore = !isInteractiveAt(clientX, clientY);
  if (ignore !== state.ignoringMouse) {
    state.ignoringMouse = ignore;
    HOST.setIgnoreMouse(ignore);
  }
}

// ---------- 启动 ----------

async function boot() {
  state.config = await HOST.getConfig();
  state.scale = (state.config.window && state.config.window.scale) || 0.22;
  if (state.config.interaction && typeof state.config.interaction === "object") {
    state.interaction = { ...state.interaction, ...state.config.interaction };
  }
  const savedVol = state.config.tts && state.config.tts.volume;
  if (savedVol !== undefined && Number.isFinite(Number(savedVol))) {
    state.volume = clamp(Number(savedVol), 0, 1);
  }
  state.lastSize = { w: window.innerWidth, h: window.innerHeight };
  state.app = new PIXI.Application({
    view: canvas,
    backgroundAlpha: 0,
    antialias: true,
    preserveDrawingBuffer: true,
    width: window.innerWidth,
    height: window.innerHeight,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
  });

  state.app.ticker.add(() => {
    if (state.model) {
      try { state.model.update(state.app.ticker.deltaMS); } catch (e) { /* ignore */ }
    }
    positionBubble();
  });

  if (typeof HOST.onVisibilityChange === "function") {
    HOST.onVisibilityChange((visible) => {
      if (!state.app || !state.app.ticker) return;
      if (visible) state.app.ticker.start();
      else state.app.ticker.stop();
    });
  }

  loadHistory();
  bindGlobalInteractions();
  setupChatUI();
  setupControlsUI();
  setupSettingsUI();

  window.addEventListener("resize", resizeApp);

  const active = state.config.active_local_model;
  if (active && active.entryPath) {
    await loadModel(toFileUrl(active.entryPath));
  } else {
    refreshControlsUI();
    openSettingsModal(true);
  }

  connectWebui();
  restartProactiveCopilotLoop();
}

boot().catch((err) => {
  console.error("[live2d] 启动失败:", err);
  setStatus(`启动失败：${err && err.message ? err.message : err}`);
});
