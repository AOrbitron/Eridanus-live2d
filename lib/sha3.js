// 纯 JS FIPS-202 SHA3-256 实现（兼容不含 sha3-256 的 Electron BoringSSL 环境）
const RC_LO = new Uint32Array([
  0x00000001, 0x00008082, 0x0000808a, 0x80008000, 0x0000808b, 0x80000001,
  0x80008081, 0x00008009, 0x0000008a, 0x00000088, 0x80008009, 0x8000000a,
  0x8000808b, 0x0000008b, 0x00008089, 0x00008003, 0x00008002, 0x00000080,
  0x0000800a, 0x8000000a, 0x80008081, 0x00008080, 0x80000001, 0x80008008,
]);
const RC_HI = new Uint32Array([
  0x00000000, 0x00000000, 0x80000000, 0x80000000, 0x00000000, 0x00000000,
  0x80000000, 0x80000000, 0x00000000, 0x00000000, 0x00000000, 0x00000000,
  0x00000000, 0x80000000, 0x80000000, 0x80000000, 0x80000000, 0x80000000,
  0x00000000, 0x80000000, 0x80000000, 0x80000000, 0x00000000, 0x80000000,
]);
const RHO = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43,
  25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14,
];
const PI_IDX = [
  0, 10, 20, 5, 15, 16, 1, 11, 21, 6, 7, 17, 2,
  12, 22, 23, 8, 18, 3, 13, 14, 24, 9, 19, 4,
];

function keccakF1600(s) {
  const bcLo = new Uint32Array(5);
  const bcHi = new Uint32Array(5);
  const tLo = new Uint32Array(25);
  const tHi = new Uint32Array(25);
  const sLo = s[0];
  const sHi = s[1];

  for (let round = 0; round < 24; round += 1) {
    for (let x = 0; x < 5; x += 1) {
      bcLo[x] = sLo[x] ^ sLo[x + 5] ^ sLo[x + 10] ^ sLo[x + 15] ^ sLo[x + 20];
      bcHi[x] = sHi[x] ^ sHi[x + 5] ^ sHi[x + 10] ^ sHi[x + 15] ^ sHi[x + 20];
    }
    for (let x = 0; x < 5; x += 1) {
      const xp = (x + 1) % 5;
      const xm = (x + 4) % 5;
      const dLo = bcLo[xm] ^ ((bcLo[xp] << 1) | (bcHi[xp] >>> 31));
      const dHi = bcHi[xm] ^ ((bcHi[xp] << 1) | (bcLo[xp] >>> 31));
      for (let y = 0; y < 25; y += 5) {
        sLo[y + x] ^= dLo;
        sHi[y + x] ^= dHi;
      }
    }
    for (let i = 0; i < 25; i += 1) {
      const r = RHO[i];
      const lo = sLo[i];
      const hi = sHi[i];
      const dst = PI_IDX[i];
      if (r === 0) {
        tLo[dst] = lo;
        tHi[dst] = hi;
      } else if (r < 32) {
        tLo[dst] = (lo << r) | (hi >>> (32 - r));
        tHi[dst] = (hi << r) | (lo >>> (32 - r));
      } else {
        const rr = r - 32;
        tLo[dst] = (hi << rr) | (lo >>> (32 - rr));
        tHi[dst] = (lo << rr) | (hi >>> (32 - rr));
      }
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x += 1) {
        const x1 = y + ((x + 1) % 5);
        const x2 = y + ((x + 2) % 5);
        sLo[y + x] = tLo[y + x] ^ ((~tLo[x1]) & tLo[x2]);
        sHi[y + x] = tHi[y + x] ^ ((~tHi[x1]) & tHi[x2]);
      }
    }
    sLo[0] ^= RC_LO[round];
    sHi[0] ^= RC_HI[round];
  }
}

function sha3_256(input) {
  const msg = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ""), "utf8");
  const rate = 136; // (1600 - 512) / 8
  const blockCount = Math.floor(msg.length / rate) + 1;
  const padded = Buffer.alloc(blockCount * rate);
  msg.copy(padded);
  padded[msg.length] ^= 0x06;
  padded[padded.length - 1] ^= 0x80;

  const state = [new Uint32Array(25), new Uint32Array(25)];
  for (let off = 0; off < padded.length; off += rate) {
    for (let w = 0; w < rate / 8; w += 1) {
      const i = off + w * 8;
      state[0][w] ^= padded.readUInt32LE(i);
      state[1][w] ^= padded.readUInt32LE(i + 4);
    }
    keccakF1600(state);
  }

  const out = Buffer.alloc(32);
  for (let w = 0; w < 4; w += 1) {
    out.writeUInt32LE(state[0][w], w * 8);
    out.writeUInt32LE(state[1][w], w * 8 + 4);
  }
  return out.toString("hex");
}

module.exports = { sha3_256 };
