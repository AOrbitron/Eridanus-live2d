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
    copilot_chat: true,
    copilot_proactive: false,
    copilot_interval_sec: 45,
  },
  muted: false,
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
  audioContext: null,
  audioQueue: [],
  audioPlaying: false,
  activeSource: null,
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

function mediaUrl(fileOrUrl, name) {
  const raw = String(fileOrUrl || "").trim();
  if (!raw) return raw;
  if (/^https?:\/\//i.test(raw) || raw.startsWith("data:")) return raw;
  if (raw.startsWith("base64://")) return "data:image/png;base64," + raw.slice("base64://".length);
  // 任何服务端文件（包括 JM 预览图、JM PDF、ASMR 音轨/封面等）均通过远程 /api/chat/file 跨设备读取
  const p = raw.startsWith("file://") ? raw : "file://" + raw;
  let q = "path=" + encodeURIComponent(p);
  if (name) q += "&name=" + encodeURIComponent(name);
  return appendAuthQuery(apiUrl("/api/chat/file?" + q));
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
      state.model.destroy({ children: true });
    } catch (err) { /* ignore */ }
  }
  state.model = null;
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
  return state.audioContext;
}

function stopCurrentAudio() {
  state.audioQueue = [];
  if (state.activeSource) {
    try { state.activeSource.stop(); } catch (e) { /* ignore */ }
    state.activeSource = null;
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
    analyser.connect(ctx.destination);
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

async function synthesizeTTS(text) {
  if (state.muted) return null;
  const cfg = (state.config && state.config.tts) || {};
  if (cfg.enable === false) return null;
  const t = String(text || "").trim();
  if (!t) return null;

  const resp = await fetch(
    apiUrl("/live2dchat/tts"),
    fetchOpts({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: t, speaker: cfg.speaker || "" }),
    })
  );
  if (!resp.ok) {
    if (resp.status === 404 || resp.status === 405) return null;
    let errMsg = "HTTP " + resp.status;
    try {
      const j = await resp.json();
      if (j && j.error) errMsg = j.error;
    } catch (e) { /* ignore */ }
    throw new Error(errMsg);
  }
  return await resp.arrayBuffer();
}

// ---------- 气泡（智能避让面部，避免表情包遮脸） ----------

function _extendBubbleTimeout(durationMs) {
  if (state.bubbleTimer) window.clearTimeout(state.bubbleTimer);
  state.bubbleTimer = window.setTimeout(() => bubbleEl.classList.remove("visible"), durationMs);
}

function _showBubbleEl(durationMs) {
  bubbleEl.classList.add("visible");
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
      for (const id of ["DREFTouchBoxHead", "face", "lian", "H_qianfa1", "toufa5"]) {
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
        return { x: minX - 10, y: minY - 6, width: w + 20, height: h + 16 };
      }
    }
  } catch (e) { /* fallback below */ }
  return {
    x: modelBounds.x + modelBounds.width * 0.28,
    y: modelBounds.y,
    width: modelBounds.width * 0.44,
    height: modelBounds.height * 0.28,
  };
}

function computeBubblePlacement({ bw, bh, vw, vh, headRect, bottomReserved = 60 }) {
  const pad = 8;
  const safeBottom = Math.max(pad + 40, vh - bottomReserved);
  const maxLeft = Math.max(pad, vw - bw - pad);
  const maxTop = Math.max(pad, safeBottom - bh);

  const aboveTop = headRect.y - bh - 12;
  if (aboveTop >= pad) {
    const cx = headRect.x + headRect.width / 2 - bw / 2;
    return { left: clamp(cx, pad, maxLeft), top: aboveTop, posClass: "pos-top" };
  }

  const sideTop = clamp(headRect.y + 6, pad, maxTop);
  const rightLeft = headRect.x + headRect.width + 14;
  if (rightLeft + bw <= vw - pad) {
    return { left: rightLeft, top: sideTop, posClass: "pos-right" };
  }

  const leftLeft = headRect.x - bw - 14;
  if (leftLeft >= pad) {
    return { left: leftLeft, top: sideTop, posClass: "pos-left" };
  }

  const chestTop = clamp(headRect.y + headRect.height + 12, pad, maxTop);
  const spots = [
    { left: maxLeft, top: pad, posClass: "pos-float" },
    { left: pad, top: pad, posClass: "pos-float" },
    { left: maxLeft, top: chestTop, posClass: "pos-float" },
    { left: pad, top: chestTop, posClass: "pos-float" },
  ];
  let best = spots[0];
  let bestOverlap = Infinity;
  for (const s of spots) {
    const overlap = rectIntersectionArea({ x: s.left, y: s.top, width: bw, height: bh }, headRect);
    if (overlap < bestOverlap) {
      bestOverlap = overlap;
      best = s;
    }
  }
  return best;
}

function positionBubble() {
  if (!state.model || !bubbleEl.classList.contains("visible")) return;
  let b;
  try { b = state.model.getBounds(); } catch (e) { return; }
  const bw = bubbleEl.offsetWidth || 120;
  const bh = bubbleEl.offsetHeight || 44;
  const headRect = getHeadViewportRect(state.model, b);
  const placed = computeBubblePlacement({
    bw,
    bh,
    vw: window.innerWidth || 520,
    vh: window.innerHeight || 680,
    headRect,
    bottomReserved: 60,
  });
  bubbleEl.classList.remove("pos-top", "pos-left", "pos-right", "pos-float");
  bubbleEl.classList.add(placed.posClass);
  bubbleEl.style.left = Math.round(placed.left) + "px";
  bubbleEl.style.top = Math.round(placed.top) + "px";
  bubbleEl.style.transform = "none";
}

function showBubble(text, durationMs) {
  showBubbleMedia(text, [], durationMs);
}

function showBubbleMedia(text, images, durationMs) {
  bubbleEl.textContent = "";
  const cleanText = String(text || "").trim();
  const imgList = Array.isArray(images) ? images.filter(Boolean).slice(0, 4) : [];
  bubbleEl.classList.toggle("has-media", imgList.length > 0);
  if (cleanText) {
    const p = document.createElement("div");
    p.textContent = cleanText;
    bubbleEl.appendChild(p);
  }
  if (imgList.length) {
    const wrap = document.createElement("div");
    wrap.className = imgList.length > 1 ? "bubble-media multi" : "bubble-media";
    for (const url of imgList) {
      const img = document.createElement("img");
      img.src = url;
      img.addEventListener("load", positionBubble, { once: true });
      wrap.appendChild(img);
    }
    bubbleEl.appendChild(wrap);
  }
  const baseDur = cleanText ? Math.max(5500, cleanText.length * 220) : 6500;
  _showBubbleEl(Number.isFinite(durationMs) ? durationMs : baseDur);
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

function triggerAiTouchInteraction(areaLabel, motionGroup) {
  const ws = state.webuiWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  if (now - _lastTouchAiTs < 3000) return;
  _lastTouchAiTs = now;
  const text = formatTouchInteractionPrompt(areaLabel, motionGroup);
  const payload = [
    { msg_id: now, copilot: false },
    { type: "at", data: { qq: "1000000", name: "Eridanus" } },
    { type: "text", data: { text } },
  ];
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
    target.closest("#chat-bar, #history-panel, #l2d-controls, #ctl-toggle, #settings-modal")
  );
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
      suppressMedia: !!state.interaction.suppress_model_media,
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
  });

  document.getElementById("cfg-save-btn").addEventListener("click", async () => {
    const form = collectForm();
    state.config = await HOST.saveConfig(form);
    msgEl.textContent = "已保存配置，正在重新连接…";
    reconnectWebui();
  });

  document.getElementById("cfg-test-btn").addEventListener("click", async () => {
    const form = collectForm();
    msgEl.textContent = "正在登录鉴权并探测服务端…";
    const res = await HOST.testLogin({ ...form, auth_token: state.config && state.config.auth_token });
    if (res && res.ok) {
      state.config = res.state;
      msgEl.textContent = res.warning
        ? `⚠️ ${res.warning}（${res.latencyMs} ms）`
        : `✅ 连接与鉴权成功（${res.latencyMs} ms）`;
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
  syncBtn(copilotChatBtn, state.interaction.copilot_chat, "✓ 副驾驶", "副驾驶(关)");
  syncBtn(copilotProBtn, state.interaction.copilot_proactive, "✓ 主动看", "主动看");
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
    refreshControlsUI();
  });
  document.getElementById("toggle-suppress-media").addEventListener("click", () => {
    state.interaction.suppress_model_media = !state.interaction.suppress_model_media;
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
      else if (action.type === "toggle-suppress-media") document.getElementById("toggle-suppress-media").click();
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
  const payload = [
    { msg_id: Date.now(), copilot: true, proactive_copilot: !!isProactive, ...capMeta },
    { type: "at", data: { qq: "1000000", name: "Eridanus" } },
    { type: "text", data: { text: promptText } },
  ];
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
const _recentBotFrames = new Map();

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
  const base = serverBase();
  const wsBase = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  const url = appendAuthQuery(`${wsBase}/api/ws`);

  const connect = () => {
    if (gen !== _wsGen) return;
    const ws = new WebSocket(url);
    state.webuiWs = ws;
    ws.onopen = () => {
      if (gen !== _wsGen) { try { ws.close(); } catch (e) { /* ignore */ } return; }
      console.log("[live2d] 已连接 Eridanus /api/ws");
    };
    ws.onmessage = (msg) => {
      if (gen !== _wsGen) return;
      let frame;
      try { frame = JSON.parse(msg.data); } catch (err) { return; }
      handleWebuiFrame(frame);
    };
    ws.onclose = () => {
      if (gen !== _wsGen) return;
      if (state.webuiWs === ws) state.webuiWs = null;
      _wsReconnectTimer = window.setTimeout(connect, 2500);
    };
    ws.onerror = () => {
      try { ws.close(); } catch (e) { /* ignore */ }
    };
  };
  connect();
}

function handleWebuiFrame(t) {
  if (!t || typeof t !== "object") return;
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
  for (const seg of segments || []) {
    if (!seg || !seg.type) continue;
    const data = seg.data || {};
    if (seg.type === "text" && data.text) texts.push(String(data.text));
    else if (seg.type === "image") {
      const url = mediaUrl(data.file || data.url);
      if (url) images.push(url);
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
      showBubble("📎 文件" + (f.name ? `：${f.name}` : "") + "（可在历史记录中点击下载）");
    }
    addHistory("bot", "file", f.url, { name: f.name });
  }

  const joined = texts.join("\n");
  if (joined || images.length) showBubbleMedia(joined, images);
  if (joined) {
    addHistory("bot", "text", joined);
    const speakText = stripParenthetical(joined);
    const ttsPromise = speakText
      ? synthesizeTTS(speakText)
          .then((buf) => { if (buf) playAudioBuffer(buf, false); })
          .catch((e) => {
            console.error("[live2d] TTS 合成失败:", e);
            setStatus("语音失败: " + (e && e.message ? e.message : e));
            window.setTimeout(() => setStatus(""), 4000);
          })
      : Promise.resolve();
    const exprPromise = classifyEmotion(joined).then((p) => { if (p) applyEmotionPlan(p); }).catch(() => null);
    await Promise.all([ttsPromise, exprPromise]);
  }
  for (const lb of labels) {
    showBubble(lb);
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
    const payload = [
      { msg_id: Date.now(), copilot: useCopilot, ...capMeta },
      { type: "at", data: { qq: "1000000", name: "Eridanus" } },
      { type: "text", data: { text } },
    ];
    ws.send(JSON.stringify(payload));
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
  document.getElementById("quit-btn").addEventListener("click", () => HOST.quit());
}

const HISTORY_KEY = "eridanus_live2d_history";
const HISTORY_MAX = 300;

function loadHistory() {
  try { state.history = JSON.parse(window.localStorage.getItem(HISTORY_KEY) || "[]"); } catch (e) { state.history = []; }
}

function saveHistory() {
  try { window.localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(-HISTORY_MAX))); } catch (e) { /* ignore */ }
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
  log.innerHTML = "";
  for (const item of state.history || []) {
    const line = document.createElement("div");
    line.className = `h-line ${item.role === "user" ? "h-user" : "h-bot"}`;
    if (item.kind === "image") {
      const img = document.createElement("img");
      img.src = item.content;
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

function updateMouseThrough(clientX, clientY) {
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
