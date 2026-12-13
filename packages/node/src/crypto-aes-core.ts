// --- Lazy AES (FIPS 197) lookup tables ---

interface AesTables {
  sbox: Uint8Array;
  invSbox: Uint8Array;
  mul2: Uint8Array;
  mul3: Uint8Array;
  mul9: Uint8Array;
  mul11: Uint8Array;
  mul13: Uint8Array;
  mul14: Uint8Array;
}

let cachedAesTables: AesTables | undefined;

function gfMul(a: number, b: number): number {
  let p = 0;
  let x = a & 0xff;
  let y = b & 0xff;
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) p ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi !== 0) x ^= 0x1b;
    y >>>= 1;
  }
  return p;
}

function getAesTables(): AesTables {
  if (cachedAesTables !== undefined) return cachedAesTables;
  const sbox = new Uint8Array(256);
  const invSbox = new Uint8Array(256);
  const mul2 = new Uint8Array(256);
  const mul3 = new Uint8Array(256);
  const mul9 = new Uint8Array(256);
  const mul11 = new Uint8Array(256);
  const mul13 = new Uint8Array(256);
  const mul14 = new Uint8Array(256);

  for (let a = 0; a < 256; a++) {
    // Multiplicative inverse in GF(2^8): a^254 (with 0 -> 0).
    let inv = a === 0 ? 0 : 1;
    let base = a;
    let exp = 254;
    while (exp > 0) {
      if ((exp & 1) !== 0) inv = gfMul(inv, base);
      base = gfMul(base, base);
      exp >>>= 1;
    }
    const rot1 = ((inv << 1) | (inv >>> 7)) & 0xff;
    const rot2 = ((inv << 2) | (inv >>> 6)) & 0xff;
    const rot3 = ((inv << 3) | (inv >>> 5)) & 0xff;
    const rot4 = ((inv << 4) | (inv >>> 4)) & 0xff;
    const s = (inv ^ rot1 ^ rot2 ^ rot3 ^ rot4 ^ 0x63) & 0xff;
    sbox[a] = s;
    invSbox[s] = a;

    mul2[a] = gfMul(a, 2);
    mul3[a] = gfMul(a, 3);
    mul9[a] = gfMul(a, 9);
    mul11[a] = gfMul(a, 11);
    mul13[a] = gfMul(a, 13);
    mul14[a] = gfMul(a, 14);
  }

  cachedAesTables = { sbox, invSbox, mul2, mul3, mul9, mul11, mul13, mul14 };
  return cachedAesTables;
}

export interface AesSchedule {
  rk: Uint8Array;
  rounds: number;
  tables: AesTables;
}

export function expandAesKey(key: Uint8Array): AesSchedule {
  const tables = getAesTables();
  const { sbox, mul2 } = tables;
  const nk = key.byteLength >>> 2; // 4, 6, or 8
  const rounds = nk + 6; // 10, 12, or 14
  const totalWords = 4 * (rounds + 1);
  const rk = new Uint8Array(totalWords * 4);
  rk.set(key);

  let rcon = 1;
  for (let w = nk; w < totalWords; w++) {
    const prevOff = (w - 1) * 4;
    let t0 = rk[prevOff];
    let t1 = rk[prevOff + 1];
    let t2 = rk[prevOff + 2];
    let t3 = rk[prevOff + 3];

    if (w % nk === 0) {
      const rot0 = sbox[t1] ^ rcon;
      const rot1 = sbox[t2];
      const rot2 = sbox[t3];
      const rot3 = sbox[t0];
      t0 = rot0;
      t1 = rot1;
      t2 = rot2;
      t3 = rot3;
      rcon = mul2[rcon];
    } else if (nk === 8 && w % 8 === 4) {
      t0 = sbox[t0];
      t1 = sbox[t1];
      t2 = sbox[t2];
      t3 = sbox[t3];
    }

    const baseOff = (w - nk) * 4;
    const dstOff = w * 4;
    rk[dstOff] = rk[baseOff] ^ t0;
    rk[dstOff + 1] = rk[baseOff + 1] ^ t1;
    rk[dstOff + 2] = rk[baseOff + 2] ^ t2;
    rk[dstOff + 3] = rk[baseOff + 3] ^ t3;
  }

  return { rk, rounds, tables };
}

export function aesEncryptBlock(sched: AesSchedule, input: Uint8Array, out: Uint8Array): void {
  const { rk, rounds, tables } = sched;
  const { sbox, mul2, mul3 } = tables;

  let s0 = input[0] ^ rk[0];
  let s1 = input[1] ^ rk[1];
  let s2 = input[2] ^ rk[2];
  let s3 = input[3] ^ rk[3];
  let s4 = input[4] ^ rk[4];
  let s5 = input[5] ^ rk[5];
  let s6 = input[6] ^ rk[6];
  let s7 = input[7] ^ rk[7];
  let s8 = input[8] ^ rk[8];
  let s9 = input[9] ^ rk[9];
  let s10 = input[10] ^ rk[10];
  let s11 = input[11] ^ rk[11];
  let s12 = input[12] ^ rk[12];
  let s13 = input[13] ^ rk[13];
  let s14 = input[14] ^ rk[14];
  let s15 = input[15] ^ rk[15];

  for (let r = 1; r < rounds; r++) {
    // SubBytes + ShiftRows
    const a0 = sbox[s0];
    const a1 = sbox[s5];
    const a2 = sbox[s10];
    const a3 = sbox[s15];
    const a4 = sbox[s4];
    const a5 = sbox[s9];
    const a6 = sbox[s14];
    const a7 = sbox[s3];
    const a8 = sbox[s8];
    const a9 = sbox[s13];
    const a10 = sbox[s2];
    const a11 = sbox[s7];
    const a12 = sbox[s12];
    const a13 = sbox[s1];
    const a14 = sbox[s6];
    const a15 = sbox[s11];

    const kOff = r * 16;
    s0 = mul2[a0] ^ mul3[a1] ^ a2 ^ a3 ^ rk[kOff];
    s1 = a0 ^ mul2[a1] ^ mul3[a2] ^ a3 ^ rk[kOff + 1];
    s2 = a0 ^ a1 ^ mul2[a2] ^ mul3[a3] ^ rk[kOff + 2];
    s3 = mul3[a0] ^ a1 ^ a2 ^ mul2[a3] ^ rk[kOff + 3];

    s4 = mul2[a4] ^ mul3[a5] ^ a6 ^ a7 ^ rk[kOff + 4];
    s5 = a4 ^ mul2[a5] ^ mul3[a6] ^ a7 ^ rk[kOff + 5];
    s6 = a4 ^ a5 ^ mul2[a6] ^ mul3[a7] ^ rk[kOff + 6];
    s7 = mul3[a4] ^ a5 ^ a6 ^ mul2[a7] ^ rk[kOff + 7];

    s8 = mul2[a8] ^ mul3[a9] ^ a10 ^ a11 ^ rk[kOff + 8];
    s9 = a8 ^ mul2[a9] ^ mul3[a10] ^ a11 ^ rk[kOff + 9];
    s10 = a8 ^ a9 ^ mul2[a10] ^ mul3[a11] ^ rk[kOff + 10];
    s11 = mul3[a8] ^ a9 ^ a10 ^ mul2[a11] ^ rk[kOff + 11];

    s12 = mul2[a12] ^ mul3[a13] ^ a14 ^ a15 ^ rk[kOff + 12];
    s13 = a12 ^ mul2[a13] ^ mul3[a14] ^ a15 ^ rk[kOff + 13];
    s14 = a12 ^ a13 ^ mul2[a14] ^ mul3[a15] ^ rk[kOff + 14];
    s15 = mul3[a12] ^ a13 ^ a14 ^ mul2[a15] ^ rk[kOff + 15];
  }

  const fOff = rounds * 16;
  out[0] = sbox[s0] ^ rk[fOff];
  out[1] = sbox[s5] ^ rk[fOff + 1];
  out[2] = sbox[s10] ^ rk[fOff + 2];
  out[3] = sbox[s15] ^ rk[fOff + 3];
  out[4] = sbox[s4] ^ rk[fOff + 4];
  out[5] = sbox[s9] ^ rk[fOff + 5];
  out[6] = sbox[s14] ^ rk[fOff + 6];
  out[7] = sbox[s3] ^ rk[fOff + 7];
  out[8] = sbox[s8] ^ rk[fOff + 8];
  out[9] = sbox[s13] ^ rk[fOff + 9];
  out[10] = sbox[s2] ^ rk[fOff + 10];
  out[11] = sbox[s7] ^ rk[fOff + 11];
  out[12] = sbox[s12] ^ rk[fOff + 12];
  out[13] = sbox[s1] ^ rk[fOff + 13];
  out[14] = sbox[s6] ^ rk[fOff + 14];
  out[15] = sbox[s11] ^ rk[fOff + 15];
}

export function aesDecryptBlock(sched: AesSchedule, input: Uint8Array, out: Uint8Array): void {
  const { rk, rounds, tables } = sched;
  const { invSbox, mul9, mul11, mul13, mul14 } = tables;

  const initOff = rounds * 16;
  let s0 = input[0] ^ rk[initOff];
  let s1 = input[1] ^ rk[initOff + 1];
  let s2 = input[2] ^ rk[initOff + 2];
  let s3 = input[3] ^ rk[initOff + 3];
  let s4 = input[4] ^ rk[initOff + 4];
  let s5 = input[5] ^ rk[initOff + 5];
  let s6 = input[6] ^ rk[initOff + 6];
  let s7 = input[7] ^ rk[initOff + 7];
  let s8 = input[8] ^ rk[initOff + 8];
  let s9 = input[9] ^ rk[initOff + 9];
  let s10 = input[10] ^ rk[initOff + 10];
  let s11 = input[11] ^ rk[initOff + 11];
  let s12 = input[12] ^ rk[initOff + 12];
  let s13 = input[13] ^ rk[initOff + 13];
  let s14 = input[14] ^ rk[initOff + 14];
  let s15 = input[15] ^ rk[initOff + 15];

  for (let r = rounds - 1; r >= 1; r--) {
    const kOff = r * 16;
    // InvShiftRows + InvSubBytes + AddRoundKey
    const a0 = invSbox[s0] ^ rk[kOff];
    const a1 = invSbox[s13] ^ rk[kOff + 1];
    const a2 = invSbox[s10] ^ rk[kOff + 2];
    const a3 = invSbox[s7] ^ rk[kOff + 3];
    const a4 = invSbox[s4] ^ rk[kOff + 4];
    const a5 = invSbox[s1] ^ rk[kOff + 5];
    const a6 = invSbox[s14] ^ rk[kOff + 6];
    const a7 = invSbox[s11] ^ rk[kOff + 7];
    const a8 = invSbox[s8] ^ rk[kOff + 8];
    const a9 = invSbox[s5] ^ rk[kOff + 9];
    const a10 = invSbox[s2] ^ rk[kOff + 10];
    const a11 = invSbox[s15] ^ rk[kOff + 11];
    const a12 = invSbox[s12] ^ rk[kOff + 12];
    const a13 = invSbox[s9] ^ rk[kOff + 13];
    const a14 = invSbox[s6] ^ rk[kOff + 14];
    const a15 = invSbox[s3] ^ rk[kOff + 15];

    // InvMixColumns
    s0 = mul14[a0] ^ mul11[a1] ^ mul13[a2] ^ mul9[a3];
    s1 = mul9[a0] ^ mul14[a1] ^ mul11[a2] ^ mul13[a3];
    s2 = mul13[a0] ^ mul9[a1] ^ mul14[a2] ^ mul11[a3];
    s3 = mul11[a0] ^ mul13[a1] ^ mul9[a2] ^ mul14[a3];

    s4 = mul14[a4] ^ mul11[a5] ^ mul13[a6] ^ mul9[a7];
    s5 = mul9[a4] ^ mul14[a5] ^ mul11[a6] ^ mul13[a7];
    s6 = mul13[a4] ^ mul9[a5] ^ mul14[a6] ^ mul11[a7];
    s7 = mul11[a4] ^ mul13[a5] ^ mul9[a6] ^ mul14[a7];

    s8 = mul14[a8] ^ mul11[a9] ^ mul13[a10] ^ mul9[a11];
    s9 = mul9[a8] ^ mul14[a9] ^ mul11[a10] ^ mul13[a11];
    s10 = mul13[a8] ^ mul9[a9] ^ mul14[a10] ^ mul11[a11];
    s11 = mul11[a8] ^ mul13[a9] ^ mul9[a10] ^ mul14[a11];

    s12 = mul14[a12] ^ mul11[a13] ^ mul13[a14] ^ mul9[a15];
    s13 = mul9[a12] ^ mul14[a13] ^ mul11[a14] ^ mul13[a15];
    s14 = mul13[a12] ^ mul9[a13] ^ mul14[a14] ^ mul11[a15];
    s15 = mul11[a12] ^ mul13[a13] ^ mul9[a14] ^ mul14[a15];
  }

  out[0] = invSbox[s0] ^ rk[0];
  out[1] = invSbox[s13] ^ rk[1];
  out[2] = invSbox[s10] ^ rk[2];
  out[3] = invSbox[s7] ^ rk[3];
  out[4] = invSbox[s4] ^ rk[4];
  out[5] = invSbox[s1] ^ rk[5];
  out[6] = invSbox[s14] ^ rk[6];
  out[7] = invSbox[s11] ^ rk[7];
  out[8] = invSbox[s8] ^ rk[8];
  out[9] = invSbox[s5] ^ rk[9];
  out[10] = invSbox[s2] ^ rk[10];
  out[11] = invSbox[s15] ^ rk[11];
  out[12] = invSbox[s12] ^ rk[12];
  out[13] = invSbox[s9] ^ rk[13];
  out[14] = invSbox[s6] ^ rk[14];
  out[15] = invSbox[s3] ^ rk[15];
}
