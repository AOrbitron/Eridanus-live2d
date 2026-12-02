// Live2DViewerEX .wpk / .lpk 纯 Node.js 解包器（兼容 STM_1_0 / STD2_0）
// 与 Eridanus wpk_importer.py 算法一致：32 位多项式 genkey + 1024 字节复位 MSVC LCG 解密、
// 从 .moc3 推断 EyeBlink / LipSync、拆分伪动作 Expressions、去重 HitAreas。
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ZipReader } = require("./zip_reader");

const CONFIG_MLVE_HASH = crypto.createHash("md5").update("config.mlve").digest("hex");
const HASHED_ENTRY_RE = /^[0-9a-f]{32}\.bin3?$/i;

function sanitizeName(name, fallback = "item") {
  let cleaned = String(name || "").trim();
  for (const ch of '<>:"/\\|?*') cleaned = cleaned.split(ch).join("_");
  cleaned = cleaned.replace(/[\x00-\x1f]/g, "").replace(/^[ .]+|[ .]+$/g, "");
  return cleaned ? cleaned.slice(0, 100) : fallback;
}

function genkey(seed) {
  let ret = 0;
  for (let i = 0; i < seed.length; i += 1) {
    ret = (Math.imul(ret, 31) + seed.charCodeAt(i)) | 0;
  }
  return ret | 0;
}

function decryptLpkBytes(key, buf) {
  if (!key) return Buffer.from(buf);
  const out = Buffer.allocUnsafe(buf.length);
  for (let off = 0; off < buf.length; off += 1024) {
    let tmpkey = key | 0;
    const end = Math.min(buf.length, off + 1024);
    for (let idx = off; idx < end; idx += 1) {
      // JavaScript 中使用 BigInt 精确模拟 Python 64 位有符号移位：((2531011 + 214013 * tmpkey) >> 16) & 0xFFFF
      // 保持与 32 位/64 位符号扩展完全一致
      const prod = BigInt(2531011) + BigInt(214013) * BigInt(tmpkey);
      const next = Number((prod >> BigInt(16)) & BigInt(0xffff));
      tmpkey = next | 0;
      out[idx] = (next & 0xff) ^ buf[idx];
    }
  }
  return out;
}

function detectFileType(buf) {
  if (buf.subarray(0, 4).toString("latin1") === "MOC3") return { ext: ".moc3", json: null };
  if (buf.subarray(0, 3).toString("latin1") === "moc") return { ext: ".moc", json: null };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: ".png", json: null };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: ".jpg", json: null };
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
    return { ext: ".webp", json: null };
  }
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WAVE") {
    return { ext: ".wav", json: null };
  }
  if (buf.subarray(0, 4).toString("latin1") === "OggS") return { ext: ".ogg", json: null };
  if (buf.subarray(0, 3).toString("latin1") === "ID3" || (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return { ext: ".mp3", json: null };
  }
  try {
    const obj = JSON.parse(buf.toString("utf8"));
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      if (obj.Type === "Live2D Expression" || ("Parameters" in obj && "FadeInTime" in obj)) {
        return { ext: ".exp3.json", json: obj };
      }
      if ("PhysicsSettings" in obj) return { ext: ".physics3.json", json: obj };
      if ("Curves" in obj && "Meta" in obj) return { ext: ".motion3.json", json: obj };
      if ("Groups" in obj && "Version" in obj && !("FileReferences" in obj)) return { ext: ".pose3.json", json: obj };
      if ("Parameters" in obj && "Parts" in obj) return { ext: ".cdi3.json", json: obj };
      if ("UserData" in obj) return { ext: ".userdata3.json", json: obj };
      return { ext: ".json", json: obj };
    }
  } catch (e) { /* binary */ }
  return { ext: ".bin", json: null };
}

function isExpressionJson(obj) {
  return Boolean(
    obj &&
    typeof obj === "object" &&
    (obj.Type === "Live2D Expression" || ("Parameters" in obj && "FadeInTime" in obj && !("Curves" in obj)))
  );
}

function inferCubismGroups(mocBytes) {
  const txt = mocBytes.toString("latin1");
  const has = (tok) => txt.includes(tok);
  const groups = [];

  const eyeIds = [];
  if (has("ParamEyeLOpen")) eyeIds.push("ParamEyeLOpen");
  else if (has("PARAM_EYE_L_OPEN")) eyeIds.push("PARAM_EYE_L_OPEN");
  if (has("ParamEyeROpen")) eyeIds.push("ParamEyeROpen");
  else if (has("PARAM_EYE_R_OPEN")) eyeIds.push("PARAM_EYE_R_OPEN");
  if (eyeIds.length) groups.push({ Target: "Parameter", Name: "EyeBlink", Ids: eyeIds });

  const lipIds = [];
  if (has("ParamMouthOpenY")) lipIds.push("ParamMouthOpenY");
  else if (has("PARAM_MOUTH_OPEN_Y")) lipIds.push("PARAM_MOUTH_OPEN_Y");
  if (lipIds.length) groups.push({ Target: "Parameter", Name: "LipSync", Ids: lipIds });
  return groups;
}

function extractWpkOrLpk(srcPath, modelsRoot) {
  const absSrc = path.resolve(srcPath);
  if (!fs.existsSync(absSrc)) {
    throw new Error(`未找到安装包：${absSrc}`);
  }
  const outerZip = ZipReader.fromFile(absSrc);
  const outerNames = outerZip.listNames();

  let wpMeta = {};
  let lpkZip = outerZip;
  let avatarBytes = null;
  let previewBytes = null;

  const lpkInside = outerNames.find((n) => n.toLowerCase().endsWith(".lpk"));
  if (lpkInside) {
    lpkZip = new ZipReader(outerZip.readEntry(lpkInside));
    const cfgName = outerNames.find((n) => n.toLowerCase().endsWith("config.json"));
    if (cfgName) {
      wpMeta = JSON.parse(outerZip.readEntry(cfgName).toString("utf8"));
    }
    if (wpMeta.previewFile) {
      const pName = outerNames.find((n) => n === wpMeta.previewFile || path.posix.basename(n) === path.posix.basename(wpMeta.previewFile));
      if (pName) previewBytes = outerZip.readEntry(pName);
    }
    const imgCands = outerNames.filter((n) => /\.(png|jpg|jpeg|webp)$/i.test(n));
    for (const ic of imgCands) {
      const raw = outerZip.readEntry(ic);
      if (path.posix.basename(ic) === "avatar.png") avatarBytes = raw;
      else if (!previewBytes && ic !== wpMeta.previewFile) previewBytes = raw;
    }
  } else if (outerZip.has("config.json")) {
    try { wpMeta = JSON.parse(outerZip.readEntry("config.json").toString("utf8")); } catch (e) { /* ignore */ }
  }

  const lpkNames = lpkZip.listNames();
  const mlveName = lpkNames.includes(CONFIG_MLVE_HASH)
    ? CONFIG_MLVE_HASH
    : (lpkNames.includes("config.mlve") ? "config.mlve" : lpkNames.find((n) => n.startsWith(CONFIG_MLVE_HASH)));
  if (!mlveName) {
    throw new Error("未在包内找到 config.mlve，无法识别模型结构");
  }

  const mlveRaw = lpkZip.readEntry(mlveName);
  let mlve;
  try {
    mlve = JSON.parse(mlveRaw.toString("utf8"));
  } catch (e) {
    let keyStr = "";
    if (wpMeta.type != null && wpMeta.metaData) keyStr = String(wpMeta.type) + String(wpMeta.metaData);
    else if (wpMeta.id && wpMeta.encryptKey) keyStr = String(wpMeta.id) + String(wpMeta.encryptKey);
    mlve = JSON.parse(decryptLpkBytes(genkey(keyStr), mlveRaw).toString("utf8"));
  }

  const fmt = String(mlve.type || "STD2_0");
  const isEncrypted = String(mlve.encrypt ?? "true").toLowerCase() === "true";
  if (fmt === "STM_1_0" && isEncrypted && (wpMeta.fileId == null || !wpMeta.metaData)) {
    throw new Error("STM_1_0 格式缺少外层 config.json 的 fileId/metaData");
  }

  const deriveKey = (entryName) => {
    if (!isEncrypted && fmt === "STM_1_0") return 0;
    if (fmt === "STM_1_0") {
      return genkey(String(mlve.id || "") + String(wpMeta.fileId || "") + entryName + String(wpMeta.metaData || ""));
    }
    if (fmt === "STD2_0") {
      return genkey(String(mlve.id || "") + entryName);
    }
    throw new Error(`不支持的 LPK 格式: ${fmt}`);
  };

  const title = sanitizeName(wpMeta.title || mlve.id || path.basename(absSrc, path.extname(absSrc)), "live2d_model");
  const outDir = path.join(modelsRoot, title);
  fs.mkdirSync(outDir, { recursive: true });

  if (previewBytes) fs.writeFileSync(path.join(outDir, "preview.png"), previewBytes);
  if (avatarBytes) fs.writeFileSync(path.join(outDir, "avatar.png"), avatarBytes);
  if (Object.keys(wpMeta).length) {
    fs.writeFileSync(path.join(outDir, "workshop_meta.json"), JSON.stringify(wpMeta, null, 2), "utf8");
  }

  const lpkNameSet = new Set(lpkNames);
  const decryptedCache = new Map();
  const writtenMap = new Map();
  const usedTargets = new Set();

  const readEntryDecrypted = (entryName) => {
    if (decryptedCache.has(entryName)) return decryptedCache.get(entryName);
    const raw = lpkZip.readEntry(entryName);
    const dec = HASHED_ENTRY_RE.test(entryName) ? decryptLpkBytes(deriveKey(entryName), raw) : raw;
    decryptedCache.set(entryName, dec);
    return dec;
  };

  const uniqueTarget = (preferredRel) => {
    let rel = preferredRel.replace(/\\/g, "/").replace(/^\/+/, "");
    const parsed = path.posix.parse(rel);
    let cand = rel;
    let i = 2;
    while (usedTargets.has(cand.toLowerCase())) {
      cand = parsed.dir ? `${parsed.dir}/${parsed.name}_${i}${parsed.ext}` : `${parsed.name}_${i}${parsed.ext}`;
      i += 1;
    }
    usedTargets.add(cand.toLowerCase());
    return cand;
  };

  const writeAsset = (entryName, subdir, stemHint, extOverride = null) => {
    if (!entryName || !lpkNameSet.has(entryName)) return null;
    if (writtenMap.has(entryName)) return writtenMap.get(entryName);
    const dec = readEntryDecrypted(entryName);
    const detected = detectFileType(dec);
    const ext = extOverride || detected.ext;
    const stem = sanitizeName(stemHint || path.basename(entryName, path.extname(entryName)), "asset");
    const preferred = subdir ? `${subdir}/${stem}${ext}` : `${stem}${ext}`;
    const rel = uniqueTarget(preferred);
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, dec);
    writtenMap.set(entryName, rel);
    return rel;
  };

  const entryPaths = [];
  const list = Array.isArray(mlve.list) ? mlve.list : [];
  for (let mIdx = 0; mIdx < list.length; mIdx += 1) {
    const modelSpec = list[mIdx] || {};
    const charName = sanitizeName(modelSpec.character || title, `character_${mIdx}`);
    const costumes = Array.isArray(modelSpec.costume) && modelSpec.costume.length ? modelSpec.costume : [modelSpec];

    for (let cIdx = 0; cIdx < costumes.length; cIdx += 1) {
      const costume = costumes[cIdx] || {};
      const modelEntry = costume.path;
      if (!modelEntry || !lpkNameSet.has(modelEntry)) continue;

      const rawModel = JSON.parse(readEntryDecrypted(modelEntry).toString("utf8"));
      const single = list.length === 1 && costumes.length === 1;
      const prefix = single ? "" : `${charName}${costumes.length > 1 ? `_c${cIdx}` : ""}/`;
      const modelBase = single ? title : sanitizeName(`${charName}_${costume.name || cIdx}`, "model");
      const sub = (folder) => (prefix ? `${prefix}${folder}` : folder).replace(/\/$/, "");

      const refs = rawModel.FileReferences || rawModel;
      const mocEntry = refs.Moc || rawModel.model;
      const mocRel = mocEntry ? writeAsset(mocEntry, prefix.replace(/\/$/, ""), modelBase) : null;
      if (!mocRel) continue;
      if (mocRel.toLowerCase().endsWith(".moc")) {
        throw new Error(`模型「${title}」为旧版 Cubism 2 (.moc)，当前渲染器仅支持 Cubism 3/4 (.moc3)`);
      }

      const mocBytes = readEntryDecrypted(mocEntry);
      const texEntries = refs.Textures || rawModel.textures || [];
      const textures = [];
      for (let i = 0; i < texEntries.length; i += 1) {
        const rel = writeAsset(texEntries[i], sub("textures"), `texture_${String(i).padStart(2, "0")}`);
        if (rel) textures.push(rel);
      }

      const physEntry = refs.Physics || (refs.PhysicsV2 && refs.PhysicsV2.File) || rawModel.physics;
      const poseEntry = refs.Pose || rawModel.pose;
      const cdiEntry = refs.DisplayInfo || rawModel.display_info;
      const udataEntry = refs.UserData || rawModel.userdata;

      const physicsRel = physEntry ? writeAsset(physEntry, prefix.replace(/\/$/, ""), modelBase, ".physics3.json") : null;
      const poseRel = poseEntry ? writeAsset(poseEntry, prefix.replace(/\/$/, ""), modelBase, ".pose3.json") : null;
      const cdiRel = cdiEntry ? writeAsset(cdiEntry, prefix.replace(/\/$/, ""), modelBase, ".cdi3.json") : null;
      const udataRel = udataEntry ? writeAsset(udataEntry, prefix.replace(/\/$/, ""), modelBase, ".userdata3.json") : null;

      const expressions = [];
      const seenExpr = new Set();
      for (const exp of refs.Expressions || rawModel.expressions || []) {
        let ename = String(exp.Name || exp.name || "expr");
        if (ename.toLowerCase().endsWith(".exp3.json")) ename = ename.slice(0, -10);
        else if (ename.toLowerCase().endsWith(".exp3")) ename = ename.slice(0, -5);
        const efile = exp.File || exp.file;
        const rel = writeAsset(efile, sub("expressions"), ename, ".exp3.json");
        if (rel && !seenExpr.has(ename)) {
          seenExpr.add(ename);
          expressions.push({ Name: ename, File: rel });
        }
      }

      const motions = {};
      const expTriggers = {};
      const rawMotions = refs.Motions || rawModel.motions || {};
      for (const [grp, items] of Object.entries(rawMotions)) {
        if (!Array.isArray(items)) continue;
        const groupOut = [];
        for (let idx = 0; idx < items.length; idx += 1) {
          const item = items[idx] || {};
          const mfile = item.File || item.file;
          if (!mfile || !lpkNameSet.has(mfile)) continue;
          const mDec = readEntryDecrypted(mfile);
          const { json: mObj } = detectFileType(mDec);
          if (mObj && isExpressionJson(mObj)) {
            const rel = writeAsset(mfile, sub("expressions"), item.Name || grp, ".exp3.json");
            if (rel && !seenExpr.has(grp)) {
              seenExpr.add(grp);
              expressions.push({ Name: grp, File: rel });
            }
            expTriggers[grp] = grp;
            continue;
          }

          const rel = writeAsset(mfile, sub("motions"), `${grp}_${String(idx).padStart(2, "0")}`, ".motion3.json");
          if (!rel) continue;
          const slot = { File: rel };
          const sfile = item.Sound || item.sound;
          if (sfile && lpkNameSet.has(sfile)) {
            const srel = writeAsset(sfile, sub("sounds"), `${grp}_${String(idx).padStart(2, "0")}`);
            if (srel) slot.Sound = srel;
          }
          for (const k of ["FadeInTime", "FadeOutTime", "Text", "TextDuration", "Command", "PostCommand"]) {
            if (item[k] !== undefined && item[k] !== null && item[k] !== "") slot[k] = item[k];
          }
          groupOut.push(slot);
        }
        if (groupOut.length) motions[grp] = groupOut;
      }

      const hitAreas = [];
      const seenHitNames = new Set();
      for (const ha of rawModel.HitAreas || rawModel.hit_areas || []) {
        if (!ha || typeof ha !== "object" || !ha.Id) continue;
        const baseName = String(ha.Name || ha.Motion || ha.Id).trim() || String(ha.Id);
        let name = baseName;
        let suffix = 2;
        while (seenHitNames.has(name)) {
          name = `${baseName}#${suffix}`;
          suffix += 1;
        }
        seenHitNames.add(name);
        const entry = { Name: name, Id: ha.Id };
        if (ha.Motion) entry.Motion = ha.Motion;
        if (name !== baseName) entry.GroupName = baseName;
        hitAreas.push(entry);
      }

      const fileRefs = { Moc: mocRel, Textures: textures };
      if (physicsRel) fileRefs.Physics = physicsRel;
      if (poseRel) fileRefs.Pose = poseRel;
      if (cdiRel) fileRefs.DisplayInfo = cdiRel;
      if (udataRel) fileRefs.UserData = udataRel;
      if (expressions.length) fileRefs.Expressions = expressions;
      if (Object.keys(motions).length) fileRefs.Motions = motions;

      const groups = (Array.isArray(rawModel.Groups) && rawModel.Groups.length)
        ? rawModel.Groups
        : inferCubismGroups(mocBytes);

      const outModel = { Version: rawModel.Version || 3, FileReferences: fileRefs, Groups: groups };
      if (hitAreas.length) outModel.HitAreas = hitAreas;
      if (rawModel.Controllers) outModel.Controllers = rawModel.Controllers;
      if (Object.keys(expTriggers).length) outModel.ExpressionTriggers = expTriggers;

      const outJsonRel = prefix ? `${prefix}${modelBase}.model3.json` : `${modelBase}.model3.json`;
      const outJsonPath = path.join(outDir, outJsonRel);
      fs.writeFileSync(outJsonPath, JSON.stringify(outModel, null, 2), "utf8");
      entryPaths.push(outJsonPath);
    }
  }

  if (!entryPaths.length) {
    throw new Error(`安装包「${title}」未能还原任何有效 Cubism 3/4 模型`);
  }

  return {
    title,
    outputDir: outDir,
    entryPath: entryPaths[0],
    entryPaths,
    fileCount: writtenMap.size,
  };
}

module.exports = { extractWpkOrLpk, genkey, decryptLpkBytes };
