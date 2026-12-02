// 轻量级纯 Node.js ZIP 读取器（支持 STORE / DEFLATE 与 UTF-8 文件名）
const fs = require("fs");
const zlib = require("zlib");

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

class ZipReader {
  constructor(buffer) {
    if (!Buffer.isBuffer(buffer)) {
      throw new TypeError("ZipReader requires a Buffer");
    }
    this.buf = buffer;
    this.entries = new Map();
    this._parseCentralDirectory();
  }

  static fromFile(filePath) {
    return new ZipReader(fs.readFileSync(filePath));
  }

  _findEocdOffset() {
    const minOff = Math.max(0, this.buf.length - 65557);
    for (let i = this.buf.length - 22; i >= minOff; i -= 1) {
      if (this.buf.readUInt32LE(i) === EOCD_SIG) {
        const commentLen = this.buf.readUInt16LE(i + 20);
        if (i + 22 + commentLen <= this.buf.length) return i;
      }
    }
    throw new Error("无效的 ZIP/WPK/LPK 文件（未找到 EOCD 目录尾）");
  }

  _parseCentralDirectory() {
    const eocdOff = this._findEocdOffset();
    const totalEntries = this.buf.readUInt16LE(eocdOff + 10);
    const cdSize = this.buf.readUInt32LE(eocdOff + 12);
    const cdOffset = this.buf.readUInt32LE(eocdOff + 16);
    if (cdOffset + cdSize > this.buf.length) {
      throw new Error("ZIP 中央目录越界");
    }

    let pos = cdOffset;
    for (let idx = 0; idx < totalEntries && pos + 46 <= cdOffset + cdSize; idx += 1) {
      const sig = this.buf.readUInt32LE(pos);
      if (sig !== CD_SIG) break;
      const flags = this.buf.readUInt16LE(pos + 8);
      const method = this.buf.readUInt16LE(pos + 10);
      const compressedSize = this.buf.readUInt32LE(pos + 20);
      const uncompressedSize = this.buf.readUInt32LE(pos + 24);
      const nameLen = this.buf.readUInt16LE(pos + 28);
      const extraLen = this.buf.readUInt16LE(pos + 30);
      const commentLen = this.buf.readUInt16LE(pos + 32);
      const localHeaderOffset = this.buf.readUInt32LE(pos + 42);

      const nameBuf = this.buf.subarray(pos + 46, pos + 46 + nameLen);
      // 标志位 bit 11 表示 UTF-8，否则按 UTF-8 / latin1 兼容解码
      const name = (flags & 0x0800) ? nameBuf.toString("utf8") : nameBuf.toString("utf8");
      if (!name.endsWith("/")) {
        this.entries.set(name, {
          name,
          method,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        });
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
  }

  listNames() {
    return Array.from(this.entries.keys());
  }

  has(name) {
    return this.entries.has(name);
  }

  readEntry(name) {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`压缩包缺少条目: ${name}`);
    const off = entry.localHeaderOffset;
    if (off + 30 > this.buf.length || this.buf.readUInt32LE(off) !== LFH_SIG) {
      throw new Error(`无效的 ZIP 本地文件头: ${name}`);
    }
    const lfhNameLen = this.buf.readUInt16LE(off + 26);
    const lfhExtraLen = this.buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > this.buf.length) {
      throw new Error(`ZIP 条目数据越界: ${name}`);
    }
    const raw = this.buf.subarray(dataStart, dataEnd);
    if (entry.method === 0) return Buffer.from(raw);
    if (entry.method === 8) return zlib.inflateRawSync(raw);
    throw new Error(`不支持的 ZIP 压缩方式 (${entry.method}): ${name}`);
  }
}

module.exports = { ZipReader };
